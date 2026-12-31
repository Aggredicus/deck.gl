"""Local reconstruction, EXIF/XMP checks, diagnostics and preview generation."""

import hashlib
import json
import math
import os
import re
import shutil
import statistics
import struct
import subprocess
import sys
import tempfile
from datetime import datetime
from pathlib import Path

from PIL import Image, ImageStat

try:
    from osgeo import gdal, osr

    gdal.UseExceptions()
except ImportError:
    gdal = None
    osr = None

PRODUCTS = {
    'ortho': 'odm_orthophoto/odm_orthophoto.tif',
    'mosaic': 'unlocated-mosaic.tif',
    'cloud': 'odm_georeferencing/odm_georeferenced_model.laz',
    'model': 'odm_texturing/odm_textured_model_geo.glb',
    'surface': 'odm_dem/dsm.tif',
    'report': 'odm_report/report.pdf',
    'preview': 'preview.png',
    'pgw': 'preview.pgw',
    'dsmpreview': 'dsm-preview.png',
    'registration': 'registration.json',
}

# Ordered OpenDroneMap pipeline stages used for stepped progress estimates.
ODM_STAGES = (
    ('dataset', 'Preparing images', 0.08),
    ('split', 'Grouping photos', 0.12),
    ('merge', 'Merging submodels', 0.15),
    ('opensfm', 'Aligning cameras', 0.40),
    ('openmvs', 'Building dense 3D', 0.62),
    ('odm_filterpoints', 'Filtering points', 0.68),
    ('odm_meshing', 'Building surface mesh', 0.74),
    ('mvs_texturing', 'Texturing 3D model', 0.80),
    ('odm_georeferencing', 'Georeferencing', 0.85),
    ('odm_dem', 'Generating surface model', 0.90),
    ('odm_orthophoto', 'Stitching orthophoto', 0.96),
    ('odm_report', 'Writing quality report', 0.99),
)
QUICK_STAGES = (
    ('dataset', 'Preparing images', 0.12),
    ('opensfm', 'Aligning cameras', 0.55),
    ('odm_meshing', 'Building quick mesh', 0.72),
    ('odm_georeferencing', 'Georeferencing', 0.82),
    ('odm_orthophoto', 'Stitching orthophoto', 0.95),
    ('odm_report', 'Writing quality report', 0.99),
)

_XMP_FLOAT_TAGS = {
    'latitude': r'drone-dji:GPSLatitude',
    'longitude': r'drone-dji:GPSLongt?itude',
    'relAlt': r'drone-dji:RelativeAltitude',
    'absAlt': r'drone-dji:AbsoluteAltitude',
    'pitch': r'drone-dji:GimbalPitchDegree',
    'yaw': r'drone-dji:GimbalYawDegree',
    'flightYaw': r'drone-dji:FlightYawDegree',
}


def coordinate(dms, ref, directions, limit):
    degrees, minutes, seconds = map(float, dms)
    if isinstance(ref, bytes):
        ref = ref.decode('ascii')
    ref = str(ref).strip(' \x00').upper()
    value = degrees + minutes / 60 + seconds / 3600
    if (
        ref not in tuple(directions)
        or not 0 <= value <= limit
        or not 0 <= minutes < 60
        or not 0 <= seconds < 60
    ):
        raise ValueError('Bad GPS tag')
    return value if ref == directions[0] else -value


def parse_xmp(raw):
    """Extract numeric DJI/drone XMP fields from raw JPEG header bytes."""
    match = re.search(rb'<x:xmpmeta\b.*?</x:xmpmeta>', raw, re.DOTALL | re.IGNORECASE)
    if not match:
        match = re.search(rb'<rdf:RDF\b.*?</rdf:RDF>', raw, re.DOTALL | re.IGNORECASE)
    if not match:
        return {}
    text = match.group(0).decode('utf-8', errors='replace')
    parsed = {}
    for key, tag in _XMP_FLOAT_TAGS.items():
        m = re.search(rf'{tag}\s*=\s*["\']([-+]?\d+(?:\.\d+)?)["\']', text, re.IGNORECASE)
        if not m:
            m = re.search(rf'<{tag}[^>]*>\s*([-+]?\d+(?:\.\d+)?)\s*</{tag}>', text, re.IGNORECASE)
        if m:
            val = float(m.group(1))
            if math.isfinite(val):
                parsed[key] = val if key in ('longitude', 'latitude') else round(val, 2)
    return parsed


def _parse_datetime(value):
    if not isinstance(value, str):
        return None
    clean = value.strip().rstrip('\x00')
    for fmt in ('%Y:%m:%d %H:%M:%S', '%Y-%m-%d %H:%M:%S', '%Y-%m-%dT%H:%M:%S'):
        try:
            return datetime.strptime(clean[:19], fmt).isoformat()
        except ValueError:
            continue
    return None


def _sharpness_score(image):
    """Return a fast relative sharpness estimate using discrete Laplacian variance."""
    small = image.convert('L')
    small.thumbnail((256, 256))
    w, h = small.size
    if w < 4 or h < 4:
        return None
    pixels = small.tobytes()
    # Compute interior 3x3 Laplacian variance without requiring numpy/cv2.
    total = 0.0
    total_sq = 0.0
    count = (w - 2) * (h - 2)
    for y in range(1, h - 1):
        row = y * w
        up = row - w
        dn = row + w
        for x in range(1, w - 1):
            lap = pixels[up + x] + pixels[dn + x] + pixels[row + x - 1] + pixels[row + x + 1] - 4 * pixels[row + x]
            total += lap
            total_sq += lap * lap
    mean = total / count
    return round(max(0.0, total_sq / count - mean * mean), 1)


def estimate_gsd_cm(height_m, width_px, height_px, fov_deg=82.1):
    """Estimate ground sample distance in cm/px for a nadir pinhole camera."""
    if not height_m or height_m <= 0 or not width_px or not height_px or not 15 <= fov_deg <= 150:
        return None
    diag_px = math.hypot(width_px, height_px)
    diag_m = 2 * height_m * math.tan(math.radians(fov_deg) / 2)
    return round((diag_m / diag_px) * 100, 2)


def fov_from_focal35(focal_mm):
    """Convert 35 mm equivalent focal length to diagonal field of view in degrees."""
    if not focal_mm or not 4 <= focal_mm <= 400:
        return None
    diag_35 = math.hypot(36.0, 24.0)
    return round(math.degrees(2 * math.atan(diag_35 / (2 * focal_mm))), 1)


def inspect_photo(path):
    """Read GPS, altitude, gimbal pitch, timestamp, camera info and sharpness from the original."""
    with path.open('rb') as stream:
        header_bytes = stream.read(262144)
    xmp = parse_xmp(header_bytes)
    with Image.open(path, formats=['JPEG']) as image:
        width, height = image.size
        if width * height > 80000000:
            raise ValueError('Image exceeds 80 megapixels')
        exif = image.getexif()
        gps = exif.get_ifd(34853)
        exif_sub = exif.get_ifd(34665)
        try:
            point = [coordinate(gps[4], gps[3], 'EW', 180), coordinate(gps[2], gps[1], 'NS', 90)]
            if point == [0, 0] or abs(point[1]) > 85:
                point = None
        except (ValueError, KeyError, TypeError, ZeroDivisionError, OverflowError):
            point = None
        source = 'EXIF' if point else None
        if not point and 'latitude' in xmp and 'longitude' in xmp:
            lon, lat = xmp['longitude'], xmp['latitude']
            if -180 <= lon <= 180 and -85 <= lat <= 85 and (lon or lat):
                point, source = [lon, lat], 'DJI XMP'
        alt = None
        try:
            if 6 in gps:
                alt_val = float(gps[6])
                alt_ref = gps.get(5, 0)
                if isinstance(alt_ref, bytes):
                    alt_ref = alt_ref[0] if alt_ref else 0
                if math.isfinite(alt_val) and abs(alt_val) < 20000:
                    alt = round(-alt_val if int(alt_ref) == 1 else alt_val, 2)
        except (ValueError, TypeError, ZeroDivisionError, OverflowError):
            alt = None
        if alt is None and 'absAlt' in xmp:
            alt = xmp['absAlt']
        rel_alt = xmp.get('relAlt')
        pitch = xmp.get('pitch')
        yaw = xmp.get('yaw', xmp.get('flightYaw'))
        captured = _parse_datetime(exif_sub.get(36867) or exif.get(306))
        focal35 = None
        try:
            raw_f35 = exif_sub.get(41989)
            if raw_f35 and 4 <= float(raw_f35) <= 400:
                focal35 = round(float(raw_f35), 1)
        except (ValueError, TypeError, ZeroDivisionError):
            focal35 = None
        make = str(exif.get(271, '')).strip().rstrip('\x00')
        model_name = str(exif.get(272, '')).strip().rstrip('\x00')
        camera = ' '.join(part for part in (make, model_name) if part)[:80] or None
        image.draft('RGB', (512, 512))
        image.load()
        sharpness = _sharpness_score(image)
        if sharpness is not None:
            # Keep deterministic fallback even on blank single-color images.
            if not ImageStat.Stat(image.convert('L')).stddev[0]:
                sharpness = 0.0
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    result = {'digest': digest, 'point': point, 'size': [width, height]}
    for key, value in (
        ('gpsSource', source),
        ('alt', alt),
        ('relAlt', rel_alt),
        ('pitch', pitch),
        ('yaw', yaw),
        ('captured', captured),
        ('focal35', focal35),
        ('camera', camera),
        ('sharpness', sharpness),
    ):
        if value is not None:
            result[key] = value
    return result


def flight_summary(photos, planned_height=None, fov_deg=82.1):
    """Compute height consistency, nadir pitch, sharpness, camera and GSD diagnostics."""
    diag = {
        'count': len(photos),
        'gpsCount': sum(1 for p in photos if p.get('point')),
        'missingGpsFiles': [p['file'] for p in photos if not p.get('point') and 'file' in p],
        'altitudeSource': None,
        'altitudeMedian': None,
        'altitudeMin': None,
        'altitudeMax': None,
        'altitudeSpread': None,
        'altitudeOutlierFiles': [],
        'pitchMedian': None,
        'nonNadirFiles': [],
        'sharpnessMedian': None,
        'blurryFiles': [],
        'cameras': [],
        'focal35': None,
        'estimatedFov': None,
        'estimatedGsdCm': None,
        'capturedStart': None,
        'capturedEnd': None,
        'maxGapSeconds': None,
    }
    if not photos:
        return diag

    rel_alts = [(p, p['relAlt']) for p in photos if isinstance(p.get('relAlt'), (int, float))]
    abs_alts = [(p, p['alt']) for p in photos if isinstance(p.get('alt'), (int, float))]
    chosen_alts = rel_alts if len(rel_alts) >= max(3, len(photos) // 2) else abs_alts
    if chosen_alts:
        diag['altitudeSource'] = 'relative' if chosen_alts is rel_alts else 'absolute'
        vals = [v for _, v in chosen_alts]
        med = statistics.median(vals)
        tol = max(3.0, abs(med) * 0.15)
        diag['altitudeMedian'] = round(med, 1)
        diag['altitudeMin'] = round(min(vals), 1)
        diag['altitudeMax'] = round(max(vals), 1)
        diag['altitudeSpread'] = round(max(vals) - min(vals), 1)
        diag['altitudeOutlierFiles'] = [
            p['file'] for p, v in chosen_alts if 'file' in p and abs(v - med) > tol
        ]

    pitches = [(p, p['pitch']) for p in photos if isinstance(p.get('pitch'), (int, float))]
    if pitches:
        pvals = [v for _, v in pitches]
        diag['pitchMedian'] = round(statistics.median(pvals), 1)
        diag['nonNadirFiles'] = [p['file'] for p, v in pitches if 'file' in p and v > -75.0]

    sharps = [(p, p['sharpness']) for p in photos if isinstance(p.get('sharpness'), (int, float))]
    if len(sharps) >= 5:
        svals = [v for _, v in sharps]
        smed = statistics.median(svals)
        diag['sharpnessMedian'] = round(smed, 1)
        if smed > 20.0:
            floor = max(12.0, smed * 0.30)
            diag['blurryFiles'] = [p['file'] for p, v in sharps if 'file' in p and v < floor]

    cameras = sorted({p['camera'] for p in photos if p.get('camera')})
    diag['cameras'] = cameras
    focals = [p['focal35'] for p in photos if isinstance(p.get('focal35'), (int, float))]
    if focals:
        med_focal = statistics.median(focals)
        diag['focal35'] = round(med_focal, 1)
        diag['estimatedFov'] = fov_from_focal35(med_focal)

    height_for_gsd = (
        diag['altitudeMedian']
        if diag['altitudeSource'] == 'relative' and diag['altitudeMedian'] and diag['altitudeMedian'] > 1
        else planned_height
    )
    first_size = photos[0].get('size') or [0, 0]
    effective_fov = diag['estimatedFov'] or fov_deg
    diag['estimatedGsdCm'] = estimate_gsd_cm(height_for_gsd, first_size[0], first_size[1], effective_fov)

    times = sorted(p['captured'] for p in photos if p.get('captured'))
    if times:
        diag['capturedStart'] = times[0]
        diag['capturedEnd'] = times[-1]
        if len(times) >= 2:
            epochs = [datetime.fromisoformat(t).timestamp() for t in times]
            diag['maxGapSeconds'] = round(max(b - a for a, b in zip(epochs, epochs[1:])), 1)
    return diag


def has_control(photos):
    return len({tuple(p['point']) for p in photos if p.get('point')}) >= 3


def check_flight(photos, planned_height=None, diagnostics=None):
    points = [photo['point'] for photo in photos if photo['point']]
    errors, warnings = [], []
    if len(photos) < 5:
        errors.append('Add at least five overlapping photos or video frames for this workflow.')
    if photos and not has_control(photos):
        warnings.append('Stitching is available without GPS. Location and scale will be unknown.')
    elif len(points) < len(photos):
        warnings.append(f'{len(photos) - len(points)} images have no usable GPS.')
    if len({tuple(p['size']) for p in photos}) > 1:
        warnings.append('Mixed image sizes. Check camera settings and crops.')
    if points:
        x, y = zip(*points)
        span = max((max(x) - min(x)) * math.cos(math.radians(sum(y) / len(y))), max(y) - min(y))
        if span > 0.02:
            warnings.append('Wide GPS spread. Check for images from another property.')
    diag = diagnostics or flight_summary(photos, planned_height=planned_height)
    if diag['altitudeOutlierFiles']:
        n = len(diag['altitudeOutlierFiles'])
        warnings.append(
            f"{n} photo{'s differ' if n != 1 else ' differs'} from the {diag['altitudeMedian']} m median height."
        )
    if diag['nonNadirFiles']:
        n = len(diag['nonNadirFiles'])
        warnings.append(f"{n} photo{'s are' if n != 1 else ' is'} tilted above -75° (not straight down).")
    if diag['blurryFiles']:
        n = len(diag['blurryFiles'])
        warnings.append(f"{n} photo{'s look' if n != 1 else ' looks'} softer than the rest of the batch.")
    return errors, warnings


def parse_progress(log_text, mode='quick'):
    """Map the latest ODM stage banner in process.log to a stepped percentage."""
    stages = QUICK_STAGES if mode == 'quick' else ODM_STAGES
    if not log_text:
        return {'percent': 4, 'label': 'Starting OpenDroneMap', 'stage': 0, 'total': len(stages)}
    found = re.findall(r'Running ([\w-]+) stage', log_text)
    if not found:
        return {'percent': 6, 'label': 'Starting OpenDroneMap', 'stage': 0, 'total': len(stages)}
    current = found[-1]
    for index, (key, label, pct) in enumerate(stages, start=1):
        if key == current:
            return {'percent': round(pct * 100), 'label': label, 'stage': index, 'total': len(stages)}
    return {'percent': 50, 'label': current.replace('_', ' ').capitalize(), 'stage': 0, 'total': len(stages)}


def validate_boundary(data):
    """Validate a single WGS84 GeoJSON Polygon (no holes) for optional orthophoto clipping."""
    if not isinstance(data, dict):
        raise ValueError('Boundary must be a GeoJSON object.')
    geom = data
    if geom.get('type') == 'FeatureCollection':
        features = geom.get('features') or []
        if len(features) != 1:
            raise ValueError('Use a GeoJSON file with exactly one polygon feature.')
        geom = features[0]
        if not isinstance(geom, dict):
            raise ValueError('Invalid GeoJSON feature.')
    if geom.get('type') == 'Feature':
        geom = geom.get('geometry') or {}
    if not isinstance(geom, dict) or data.get('crs') or geom.get('crs'):
        raise ValueError('Export plain WGS84 GeoJSON without a CRS override.')
    coords = geom.get('coordinates')
    if geom.get('type') != 'Polygon' or not isinstance(coords, list) or len(coords) != 1:
        raise ValueError('Use a single WGS84 Polygon without holes.')
    ring = coords[0]
    if not isinstance(ring, list) or not 4 <= len(ring) <= 501:
        raise ValueError('Polygon must have 3 to 500 vertices.')
    cleaned = []
    for pt in ring:
        if not isinstance(pt, list) or len(pt) < 2:
            raise ValueError('Invalid polygon coordinate.')
        lon, lat = float(pt[0]), float(pt[1])
        if not (-180 <= lon <= 180 and -85 <= lat <= 85):
            raise ValueError('Polygon coordinates must be [longitude, latitude] in WGS84.')
        cleaned.append([lon, lat])
    if cleaned[0] != cleaned[-1]:
        cleaned.append(cleaned[0])
    # Reject degenerate polygons using shoelace area in degree-squared space.
    area2 = abs(
        sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(cleaned, cleaned[1:]))
    )
    if area2 < 1e-12:
        raise ValueError('Polygon encloses zero area.')
    return {'type': 'Polygon', 'coordinates': [cleaned]}


def prepare(project, mode, selected=None, workspace=None, options=None, photos=()):
    """Keep separate ODM workspaces so upgrading a quick map preserves the original."""
    options = options or {}
    workspace = workspace or project
    folder = workspace / mode
    images = folder / 'images'
    images.mkdir(parents=True, exist_ok=True)
    for source in (project / 'images').glob('*.jpg'):
        if selected is not None and source.name not in selected:
            continue
        target = images / source.name
        if not target.exists():
            try:
                os.link(source, target)
            except OSError:
                temp = target.with_suffix('.part')
                shutil.copyfile(source, temp)
                temp.replace(target)
    # ODM reads GPS EXIF directly. Pass only recovered positions via its geo file.
    locations = []
    for photo in photos:
        if photo.get('gpsSource') == 'DJI XMP' and (images / photo['file']).is_file():
            lon, lat = photo['point']
            z = '' if photo.get('alt') is None else ' ' + str(photo['alt'])
            locations.append(f"{photo['file']} {lon} {lat}{z}")
    if locations:
        (folder / 'geo.txt').write_text('EPSG:4326\n' + '\n'.join(locations) + '\n', encoding='ascii')
    cmd = [
        sys.executable,
        os.environ.get('ATLAS_ODM', '/code/run.py'),
        '--project-path',
        str(workspace),
        mode,
        '--max-concurrency',
        str(max(1, min(6, int(os.getenv('ATLAS_WORKERS', '6')), os.cpu_count() or 2))),
    ]
    res = options.get('resolution')
    if res is not None and res != 'auto':
        res_val = max(0.5, min(50.0, float(res)))
        res_arg = str(int(res_val) if res_val.is_integer() else round(res_val, 2))
    else:
        res_arg = {'quick': '4', 'ortho': '1'}.get(mode, '2')
    if mode == 'quick':
        cmd += ['--fast-orthophoto', '--orthophoto-resolution', res_arg, '--feature-quality', 'medium']
    elif mode == 'ortho':
        cmd += ['--skip-3dmodel', '--pc-quality', 'medium', '--orthophoto-resolution', res_arg]
    elif mode == 'full':
        cmd += ['--gltf', '--dsm', '--pc-quality', 'medium', '--orthophoto-resolution', res_arg]
    else:
        raise ValueError('Unknown reconstruction mode')
    if options.get('autoBoundary'):
        cmd += ['--auto-boundary']
    return cmd


def raster_info(path):
    ds = gdal.Open(str(path))
    transform = ds.GetGeoTransform(can_return_null=True)
    crs = ds.GetSpatialRef()
    if not crs or not transform or ds.RasterXSize <= 0 or ds.RasterYSize <= 0:
        raise ValueError('Raster lacks a usable coordinate system or geotransform')
    ds.GetRasterBand(1).ReadRaster(0, 0, 1, 1)
    return {
        'width': ds.RasterXSize,
        'height': ds.RasterYSize,
        'crs': crs.GetName(),
        'epsg': crs.GetAuthorityCode(None),
        'pixelSize': math.hypot(transform[1], transform[4]),
        'units': crs.GetLinearUnitsName() if crs.IsProjected() else 'degrees',
    }


def write_pgw(path, transform, scale=1.0):
    """Write an ESRI world file (.pgw) matching a Web Mercator preview PNG."""
    x0, dx, rx, y0, ry, dy = transform
    sx = dx / scale
    sy = dy / scale
    # World files store pixel center coordinates.
    cx = x0 + sx / 2
    cy = y0 + sy / 2
    path.write_text(f'{sx:.10f}\n{ry:.10f}\n{rx:.10f}\n{sy:.10f}\n{cx:.10f}\n{cy:.10f}\n', encoding='ascii')


def make_preview(folder):
    """Warp only the preview to Web Mercator and write its PGW world file."""
    source = gdal.Open(str(folder / PRODUCTS['ortho']))
    vrt = gdal.Warp('', source, format='VRT', dstSRS='EPSG:3857', dstAlpha=True)
    width, height = vrt.RasterXSize, vrt.RasterYSize
    scale = min(1, 2048 / max(width, height))
    transform = vrt.GetGeoTransform()
    x, dx, _, y, _, dy = transform
    radius = 6378137

    def lon(v):
        return math.degrees(v / radius)

    def lat(v):
        return math.degrees(math.atan(math.sinh(v / radius)))

    bounds = [lon(x), lat(y + dy * height), lon(x + dx * width), lat(y)]
    out_w, out_h = max(1, round(width * scale)), max(1, round(height * scale))
    png = gdal.Translate(
        str(folder / PRODUCTS['preview']),
        vrt,
        format='PNG',
        width=out_w,
        height=out_h,
        outputType=gdal.GDT_Byte,
        resampleAlg='bilinear',
    )
    png.FlushCache()
    # Rounding the two image dimensions can yield different X and Y scales.
    write_pgw(folder / PRODUCTS['pgw'], (x, dx * width / out_w, 0, y, 0, dy * height / out_h))
    return bounds


def make_dsm_preview(folder):
    """Create a shaded Web Mercator PNG preview of the digital surface model."""
    dsm_path = folder / PRODUCTS['surface']
    if not dsm_path.exists():
        return None
    vrt = gdal.Warp('', str(dsm_path), format='VRT', dstSRS='EPSG:3857')
    scale = min(1, 1024 / max(vrt.RasterXSize, vrt.RasterYSize))
    out_w, out_h = max(1, round(vrt.RasterXSize * scale)), max(1, round(vrt.RasterYSize * scale))
    with tempfile.TemporaryDirectory(dir=folder) as work:
        small = Path(work) / 'dsm.tif'
        gdal.Translate(str(small), vrt, width=out_w, height=out_h, resampleAlg='bilinear')
        ds = gdal.Open(str(small))
        band = ds.GetRasterBand(1)
        stats = band.ComputeStatistics(False)
        low, high = stats[0], stats[1]
        if not math.isfinite(low) or not math.isfinite(high) or high <= low:
            return None
        ramp = Path(work) / 'ramp.txt'
        steps = [
            (low, (24, 58, 72)),
            (low + (high - low) * 0.25, (46, 125, 107)),
            (low + (high - low) * 0.55, (148, 199, 102)),
            (low + (high - low) * 0.80, (226, 184, 92)),
            (high, (245, 240, 225)),
        ]
        ramp.write_text(
            '\n'.join(f'{v:.3f} {r} {g} {b} 255' for v, (r, g, b) in steps) + '\nnv 0 0 0 0\n',
            encoding='ascii',
        )
        color = Path(work) / 'color.tif'
        gdal.DEMProcessing(str(color), str(small), 'color-relief', colorFilename=str(ramp), addAlpha=True)
        png = gdal.Translate(str(folder / PRODUCTS['dsmpreview']), str(color), format='PNG')
        png.FlushCache()
    return {'minZ': round(low, 2), 'maxZ': round(high, 2)}


def write_registration(folder, info):
    """Write east-up-south local registration metadata for Permaculture Terrain Explorer."""
    ortho = info.get('ortho')
    bounds = info.get('bounds')
    if not ortho or not bounds:
        return None
    w, s, e, n = bounds
    payload = {
        'schema': 'field-atlas.registration/1',
        'crs': ortho.get('crs'),
        'epsg': ortho.get('epsg'),
        'units': ortho.get('units'),
        'localAxes': 'east-up-south',
        'originLonLat': [(w + e) / 2, (s + n) / 2],
        'boundsWgs84': bounds,
        'pixelSize': ortho.get('pixelSize'),
        'verticalDatum': 'unverified',
        'georeferenced': bool(ortho.get('epsg')),
        'source': 'OpenDroneMap 3.6.2 via Field Atlas',
    }
    (folder / PRODUCTS['registration']).write_text(json.dumps(payload, indent=2), encoding='utf8')
    return payload


def clip_to_boundary(folder, boundary):
    """Clip ortho and DSM rasters to a validated WGS84 GeoJSON polygon, keeping originals untouched."""
    if not boundary or gdal is None:
        return {}
    source = gdal.Open(str(folder / PRODUCTS['ortho']))
    projected = source.GetSpatialRef()
    projected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wgs = osr.SpatialReference()
    wgs.ImportFromEPSG(4326)
    wgs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    convert = osr.CoordinateTransformation(wgs, projected)
    inverse = gdal.InvGeoTransform(source.GetGeoTransform())
    coords = [gdal.ApplyGeoTransform(inverse, *convert.TransformPoint(x, y)[:2])
              for x, y in boundary['coordinates'][0]]
    xs, ys = zip(*coords)
    if (not all(math.isfinite(v) for pair in coords for v in pair)
            or min(xs) >= source.RasterXSize or min(ys) >= source.RasterYSize
            or max(xs) <= 0 or max(ys) <= 0
            or max(xs) - min(xs) > 2 * source.RasterXSize
            or max(ys) - min(ys) > 2 * source.RasterYSize):
        raise ValueError('Choose a boundary that fits the mapped property.')
    clipped = {}
    with tempfile.TemporaryDirectory(dir=folder) as work:
        cutline = Path(work) / 'boundary.geojson'
        cutline.write_text(
            json.dumps({'type': 'FeatureCollection', 'features': [{'type': 'Feature', 'properties': {}, 'geometry': boundary}]}),
            encoding='utf8',
        )
        for key, out_name in (('ortho', 'ortho-clipped.tif'), ('surface', 'surface-clipped.tif')):
            src = folder / PRODUCTS[key]
            if not src.exists():
                continue
            dst = Path(work) / out_name
            res = gdal.Warp(
                str(dst),
                str(src),
                cutlineDSName=str(cutline),
                cropToCutline=True,
                dstAlpha=True if key == 'ortho' else False,
            )
            if res is None:
                raise ValueError('Could not clip this raster.')
            res.FlushCache()
            res = None
            raster_info(dst)
            clipped[key] = dst.stat().st_size
        for key in clipped:
            output = f'{key}-clipped.tif'
            (Path(work) / output).replace(folder / output)
    return clipped


def render_unscaled(folder, source, info):
    """Render the textured surface in pixels when ODM used arbitrary scene units."""
    target = 2048 if folder.name == 'quick' else 4096
    obj = folder / 'odm_texturing_25d/odm_textured_model_geo.obj'
    if max(source.RasterXSize, source.RasterYSize) >= target or not obj.is_file():
        return source
    binary = Path(os.environ.get('ATLAS_ODM', '/code/run.py')).parent / 'SuperBuild/install/bin/odm_orthophoto'
    try:
        corners = folder / 'odm_orthophoto/odm_orthophoto_corners.txt'
        x0, y0, x1, y1 = map(float, corners.read_text().split())
        span = max(x1 - x0, y1 - y0)
        if not math.isfinite(span) or span <= 0:
            raise ValueError('Invalid surface extent')
        with tempfile.TemporaryDirectory(dir=folder) as tmp:
            dst = Path(tmp) / 'render.tif'
            cmd = [str(binary), '-inputFiles', str(obj), '-outputFile', str(dst),
                   '-resolution', str(target / span), '-logFile', str(Path(tmp) / 'render.log'),
                   '-outputCornerFile', str(Path(tmp) / 'corners.txt'), '--config', 'GDAL_CACHEMAX', '256']
            with (folder / 'process.log').open('ab') as log:
                subprocess.run(cmd, check=True, stdout=log, stderr=subprocess.STDOUT, timeout=180)
            result = gdal.Open(str(dst))
            if max(result.RasterXSize, result.RasterYSize) > max(source.RasterXSize, source.RasterYSize):
                return result
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        info['renderWarning'] = 'Detailed render unavailable. Check the stitched image dimensions.'
    return source


def unlocated_mosaic(folder, source):
    # Copy pixels only. ODM assigns a fictitious UTM origin to unlocated images.
    width, height = source.RasterXSize, source.RasterYSize
    path = folder / PRODUCTS['mosaic']
    ds = gdal.GetDriverByName('GTiff').Create(
        str(path), width, height, source.RasterCount, source.GetRasterBand(1).DataType,
        options=['TILED=YES', 'COMPRESS=DEFLATE', 'BIGTIFF=IF_SAFER'],
    )
    for i in range(1, source.RasterCount + 1):
        src, dst = source.GetRasterBand(i), ds.GetRasterBand(i)
        dst.SetColorInterpretation(src.GetColorInterpretation())
        for y in range(0, height, 256):
            h = min(256, height - y)
            dst.WriteRaster(0, y, width, h, src.ReadRaster(0, y, width, h))
    ds.FlushCache()
    dst = ds = None
    return {'width': width, 'height': height}


def collect(folder, boundary=None, positioned=True):
    """Fail closed on a missing deliverable even if ODM exited successfully."""
    files, errors, info = {}, [], {}
    required = ['ortho'] if folder.name in ('quick', 'ortho') else ['ortho', 'cloud', 'model', 'surface']
    for key in required + ['report']:
        path = folder / PRODUCTS[key]
        try:
            length = path.stat().st_size
            if key == 'ortho':
                source = gdal.Open(str(path))
                transform = source.GetGeoTransform(can_return_null=True)
                pseudo = transform == (0, 0.1, 0, 0, 0, -0.1)
                if not positioned or pseudo or not transform or not source.GetSpatialRef():
                    info['georeferenced'] = False
                    info['mosaic'] = unlocated_mosaic(folder, render_unscaled(folder, source, info))
                    files['mosaic'] = (folder / PRODUCTS['mosaic']).stat().st_size
                    if folder.name == 'full':
                        errors.append('No map reference. Only the stitched image is available.')
                    break
                info['georeferenced'] = True
            if key in ('ortho', 'surface'):
                info[key] = raster_info(path)
            else:
                with path.open('rb') as stream:
                    header = stream.read(375)
                if key == 'cloud':
                    if (
                        header[:4] != b'LASF'
                        or len(header) < 227
                        or length <= int.from_bytes(header[96:100], 'little')
                    ):
                        raise ValueError('Invalid LAS header')
                    count = int.from_bytes(header[107:111], 'little')
                    if header[24:26] == b'\x01\x04' and len(header) >= 255:
                        count = int.from_bytes(header[247:255], 'little') or count
                    if not count:
                        raise ValueError('Empty point cloud')
                    info['points'] = count
                if key == 'model' and (
                    header[:12] != struct.pack('<4sII', b'glTF', 2, length) or length < 24
                ):
                    raise ValueError('Invalid GLB header')
                if key == 'report' and not header.startswith(b'%PDF'):
                    continue
            files[key] = length
        except (OSError, ValueError, RuntimeError, struct.error) as exc:
            if key in required:
                errors.append(f'{key} unavailable ({exc})')
    try:
        stats = json.loads((folder / 'odm_report/stats.json').read_text(encoding='utf8'))
        reconstruction = stats['reconstruction_statistics']
        info['alignment'] = {
            'used': int(reconstruction['reconstructed_shots_count']),
            'input': int(reconstruction['initial_shots_count']),
            'components': int(reconstruction['components']),
        }
        proc_stats = stats.get('odm_processing_statistics', {})
        extra_stats = {}
        if 'average_gsd' in proc_stats:
            extra_stats['gsdCm'] = round(float(proc_stats['average_gsd']), 2)
        if 'area' in proc_stats:
            extra_stats['areaM2'] = round(float(proc_stats['area']), 1)
        if 'reprojection_error' in reconstruction:
            extra_stats['reprojectionPx'] = round(float(reconstruction['reprojection_error']), 2)
        if extra_stats:
            info['stats'] = extra_stats
    except (KeyError, OSError, TypeError, ValueError, OverflowError):
        pass
    if 'mosaic' in files:
        try:
            dims = info['mosaic']
            ratio = min(1, 2048 / max(dims.values()))
            png = folder / PRODUCTS['preview']
            preview = gdal.Translate(
                str(png), str(folder / PRODUCTS['mosaic']), format='PNG',
                width=max(1, round(dims['width'] * ratio)), height=max(1, round(dims['height'] * ratio)),
                outputType=gdal.GDT_Byte, resampleAlg='bilinear',
            )
            preview.FlushCache()
            preview = None
            files['preview'] = png.stat().st_size
        except (RuntimeError, OSError, ValueError) as exc:
            info['previewError'] = str(exc)
    if 'ortho' in files:
        try:
            info['bounds'] = make_preview(folder)
            files['preview'] = (folder / PRODUCTS['preview']).stat().st_size
            pgw = folder / PRODUCTS['pgw']
            if pgw.exists():
                files['pgw'] = pgw.stat().st_size
            if write_registration(folder, info):
                files['registration'] = (folder / PRODUCTS['registration']).stat().st_size
        except (RuntimeError, OSError, ValueError, ArithmeticError) as exc:
            info['previewError'] = str(exc)
    if 'surface' in files:
        try:
            dsm_range = make_dsm_preview(folder)
            if dsm_range:
                info['dsmRange'] = dsm_range
                files['dsmpreview'] = (folder / PRODUCTS['dsmpreview']).stat().st_size
        except (RuntimeError, OSError, ValueError, ArithmeticError):
            pass
    if boundary and 'ortho' in files:
        try:
            clipped = clip_to_boundary(folder, boundary)
            if clipped:
                info['clipped'] = clipped
        except (RuntimeError, OSError, ValueError) as exc:
            info['clipError'] = f'Clip failed. Original raster preserved. {exc}'
    return {'files': files, 'info': info, 'errors': errors}
