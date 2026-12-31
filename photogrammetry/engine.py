"""Local reconstruction, EXIF checks and georeferenced preview generation."""

import hashlib
import json
import math
import os
import shutil
import struct
import sys

from osgeo import gdal
from PIL import Image

gdal.UseExceptions()
PRODUCTS = {
    'ortho': 'odm_orthophoto/odm_orthophoto.tif',
    'cloud': 'odm_georeferencing/odm_georeferenced_model.laz',
    'model': 'odm_texturing/odm_textured_model_geo.glb',
    'surface': 'odm_dem/dsm.tif',
    'report': 'odm_report/report.pdf',
    'preview': 'preview.png',
}


def coordinate(dms, ref, directions, limit):
    degrees, minutes, seconds = map(float, dms)
    if isinstance(ref, bytes):
        ref = ref.decode('ascii')
    value = degrees + minutes / 60 + seconds / 3600
    if (
        ref not in tuple(directions)
        or not 0 <= value <= limit
        or not 0 <= minutes < 60
        or not 0 <= seconds < 60
    ):
        raise ValueError('Bad GPS tag')
    return value if ref == directions[0] else -value


def inspect_photo(path):
    """Read GPS from the untouched original. Never substitute planned height for EXIF."""
    with Image.open(path, formats=['JPEG']) as image:
        width, height = image.size
        if width * height > 80000000:
            raise ValueError('Image exceeds 80 megapixels')
        gps = image.getexif().get_ifd(34853)
        try:
            point = [coordinate(gps[4], gps[3], 'EW', 180), coordinate(gps[2], gps[1], 'NS', 90)]
            if point == [0, 0] or abs(point[1]) > 85:
                point = None
        except (ValueError, KeyError, TypeError, ZeroDivisionError, OverflowError):
            point = None
        image.draft('RGB', (512, 512))
        image.load()
    with path.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    return {'digest': digest, 'point': point, 'size': [width, height]}


def check_flight(photos):
    points = [photo['point'] for photo in photos if photo['point']]
    errors, warnings = [], []
    if len(photos) < 5:
        errors.append('Add at least five overlapping photos or video frames for this workflow.')
    if len(set(map(tuple, points))) < 3:
        errors.append('Need three distinct GPS positions. Use originals from the SD card.')
    if len(points) < len(photos):
        warnings.append(f'{len(photos) - len(points)} images have no usable GPS.')
    if len({tuple(p['size']) for p in photos}) > 1:
        warnings.append('Mixed image sizes. Check camera settings and crops.')
    if points:
        x, y = zip(*points)
        span = max((max(x) - min(x)) * math.cos(math.radians(sum(y) / len(y))), max(y) - min(y))
        if span > 0.02:
            warnings.append('Wide GPS spread. Check for images from another property.')
    return errors, warnings


def prepare(project, mode, selected=None, workspace=None):
    """Keep separate ODM workspaces so upgrading a quick map preserves the original."""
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
    cmd = [
        sys.executable,
        os.environ.get('ATLAS_ODM', '/code/run.py'),
        '--project-path',
        str(workspace),
        mode,
        '--max-concurrency',
        str(max(1, min(6, int(os.getenv('ATLAS_WORKERS', '6')), os.cpu_count() or 2))),
    ]
    if mode == 'quick':
        cmd += ['--fast-orthophoto', '--orthophoto-resolution', '4', '--feature-quality', 'medium']
    elif mode == 'full':
        cmd += ['--gltf', '--dsm', '--pc-quality', 'medium', '--orthophoto-resolution', '2']
    else:
        raise ValueError('Unknown reconstruction mode')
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


def make_preview(folder):
    """Warp only the preview to Web Mercator. Preserve the full native GeoTIFF."""
    source = gdal.Open(str(folder / PRODUCTS['ortho']))
    vrt = gdal.Warp('', source, format='VRT', dstSRS='EPSG:3857', dstAlpha=True)
    width, height = vrt.RasterXSize, vrt.RasterYSize
    scale = min(1, 2048 / max(width, height))
    x, dx, _, y, _, dy = vrt.GetGeoTransform()
    radius = 6378137

    def lon(v):
        return math.degrees(v / radius)

    def lat(v):
        return math.degrees(math.atan(math.sinh(v / radius)))

    bounds = [lon(x), lat(y + dy * height), lon(x + dx * width), lat(y)]
    png = gdal.Translate(
        str(folder / PRODUCTS['preview']),
        vrt,
        format='PNG',
        width=max(1, round(width * scale)),
        height=max(1, round(height * scale)),
        outputType=gdal.GDT_Byte,
        resampleAlg='bilinear',
    )
    png.FlushCache()
    return bounds


def collect(folder):
    """Fail closed on a missing deliverable even if ODM exited successfully."""
    files, errors, info = {}, [], {}
    required = ['ortho'] if folder.name == 'quick' else ['ortho', 'cloud', 'model', 'surface']
    for key in required + ['report']:
        path = folder / PRODUCTS[key]
        try:
            length = path.stat().st_size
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
    except (KeyError, OSError, TypeError, ValueError, OverflowError):
        pass
    if 'ortho' in files:
        try:
            info['bounds'] = make_preview(folder)
            files['preview'] = (folder / PRODUCTS['preview']).stat().st_size
        except (RuntimeError, OSError, ValueError, ArithmeticError) as exc:
            info['previewError'] = str(exc)
    return {'files': files, 'info': info, 'errors': errors}
