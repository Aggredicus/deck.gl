"""Opt-in USA reference check. Keep native scale, axes, elevations and source products intact."""

import json
import math
import shutil
import tempfile
from urllib.parse import urlencode
from urllib.request import urlopen

import cv2
import laspy
import numpy as np
from osgeo import gdal, osr

from engine import PRODUCTS

SOURCES = {
    'USDA NAIP': 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPImagery/ImageServer/exportImage',
    'USGS Imagery': 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/export',
}


def mercator(bounds):
    w, s, e, n = map(math.radians, bounds)
    return np.array([w, math.asinh(math.tan(s)), e, math.asinh(math.tan(n))]) * 6378137


def estimate(photo, reference):
    """Extract only a translation supported by spatially distributed, mutual feature matches."""
    sift = cv2.SIFT_create(nfeatures=5000, contrastThreshold=0.02)

    def features(img):
        gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
        mask = cv2.erode(img[:, :, 3], np.ones((13, 13), np.uint8)) if img.shape[2] == 4 else None
        return sift.detectAndCompute(cv2.createCLAHE(2).apply(gray), mask)

    a, x = features(photo)
    b, y = features(reference)
    if min(len(a), len(b)) < 15:
        return None

    def pairs(src, dst):
        return {
            (m.queryIdx, m.trainIdx)
            for m, n in cv2.BFMatcher().knnMatch(src, dst, k=2)
            if m.distance < 0.76 * n.distance
        }

    matches = sorted(pairs(x, y) & {(j, i) for i, j in pairs(y, x)})
    if len(matches) < 12:
        return None
    p = np.float32([a[i].pt for i, j in matches])
    q = np.float32([b[j].pt for i, j in matches])
    matrix, mask = cv2.estimateAffinePartial2D(p, q, method=cv2.RANSAC, ransacReprojThreshold=3)
    if matrix is None:
        return None
    keep = mask.ravel().astype(bool)
    delta = q[keep] - p[keep]
    shift = np.median(delta, axis=0)
    error = np.linalg.norm(delta - shift, axis=1)
    h, w = photo.shape[:2]
    scale = math.hypot(*matrix[0, :2])
    rotation = math.degrees(math.atan2(matrix[1, 0], matrix[0, 0]))
    if (
        len(delta) < 12
        or keep.mean() < 0.65
        or abs(scale - 1) > 0.01
        or abs(rotation) > 0.6
        or np.percentile(error, 90) > 3
        or cv2.contourArea(cv2.convexHull(p[keep])) < w * h * 0.06
        or np.linalg.norm(shift) > min(w, h) * 0.2
    ):
        return None
    return dict(
        pixels=shift.tolist(),
        inliers=len(delta),
        matches=len(matches),
        scale=scale,
        residual=float(np.median(error)),
    )


def compare(folder, info):
    bounds = info['bounds']
    bbox = mercator(bounds)
    w, h = bbox[2:] - bbox[:2]
    ground = math.cos(math.radians((bounds[1] + bounds[3]) / 2))
    factor = min(1200 / max(w, h), ground / 0.22)
    size = tuple(max(1, round(v * factor)) for v in (w, h))
    params = urlencode(
        dict(
            bbox=','.join(map(str, bbox)),
            bboxSR=3857,
            imageSR=3857,
            size=','.join(map(str, size)),
            format='jpg',
            f='image',
        )
    )
    for name, url in SOURCES.items():
        try:
            with urlopen(url + '?' + params, timeout=18) as res:
                raw = res.read(8000001)
            if len(raw) > 8000000 or not raw.startswith(b'\xff\xd8'):
                continue
            ref = cv2.imdecode(np.frombuffer(raw, np.uint8), cv2.IMREAD_COLOR)
            if ref is not None and ref.shape[:2] == size[::-1] and ref.std() > 3:
                break
        except OSError:
            continue
    else:
        raise ValueError(
            'No US aerial reference available here. Check network and coverage. GPS placement retained.'
        )
    photo = cv2.resize(
        cv2.imread(str(folder / 'preview.png'), cv2.IMREAD_UNCHANGED),
        size,
        interpolation=cv2.INTER_AREA,
    )
    fit = estimate(photo, ref)
    result = {'provider': name, 'bounds': bounds}
    if fit and info['ortho'].get('epsg') and info['ortho']['units'] == 'metre':
        px, py = fit['pixels']
        dx, dy = px * w / size[0], -py * h / size[1]
        u, v = (bbox[2:] + bbox[:2]) / 2
        source = osr.SpatialReference()
        source.ImportFromEPSG(3857)
        target = osr.SpatialReference()
        target.ImportFromEPSG(int(info['ortho']['epsg']))
        convert = osr.CoordinateTransformation(source, target)
        delta = np.subtract(convert.TransformPoint(u + dx, v + dy), convert.TransformPoint(u, v))[
            :2
        ]
        if np.linalg.norm(delta) <= 15:
            fit.update(
                east=float(delta[0]),
                north=float(delta[1]),
                residualM=fit['residual'] * ground * w / size[0],
            )
            l, b, r, t = (bbox + [dx, dy, dx, dy]) / 6378137
            result.update(
                fit=fit,
                adjusted=list(
                    map(math.degrees, [l, math.atan(math.sinh(b)), r, math.atan(math.sinh(t))])
                ),
            )
    (folder / 'reference.jpg').write_bytes(raw)
    (folder / 'alignment.json').write_text(json.dumps(result))
    return result


def aligned(folder, run):
    """Apply a checked translation only to separate GIS copies, with a model placement sidecar."""
    check = json.loads((folder / 'alignment.json').read_text())
    fit = check.get('fit')
    if not fit:
        raise ValueError('Reference match was inconclusive.')
    dx, dy = fit['east'], fit['north']
    with tempfile.TemporaryDirectory(dir=folder) as work:
        from pathlib import Path

        out = Path(work)
        for key in ('ortho', 'surface'):
            if key in run['files']:
                path = out / (key + '.tif')
                shutil.copyfile(folder / PRODUCTS[key], path)
                ds = gdal.Open(str(path), gdal.GA_Update)
                x, a, b, y, c, d = ds.GetGeoTransform()
                ds.SetGeoTransform((x + dx, a, b, y + dy, c, d))
                ds.FlushCache()
                ds = None
        if 'cloud' in run['files']:
            with laspy.open(folder / PRODUCTS['cloud']) as src:
                head = src.header.copy()
                head.offsets = head.offsets + [dx, dy, 0]
                with laspy.open(out / 'cloud.laz', mode='w', header=head) as dst:
                    for chunk in src.chunk_iterator(100000):
                        chunk.offsets = head.offsets
                        dst.write_points(chunk)
        check.update(
            epsg=run['info']['ortho']['epsg'], modelTranslationEastNorthUpMetres=[dx, dy, 0]
        )
        (out / 'placement.json').write_text(json.dumps(check, indent=2))
        for item in out.iterdir():
            item.replace(folder / item.name)
