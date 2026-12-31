"""Non-destructive review of an ODM LAZ and its OpenMVS observation lists."""

import json
import math
import os
import re
import struct
import subprocess
import tempfile
from pathlib import Path

import laspy
import numpy as np
from osgeo import osr
from scipy.spatial import cKDTree

from engine import PRODUCTS

SAMPLE = 90000
BLOCK = 100000
POINT = np.dtype([('index', '<u4'), ('xyz', '<f4', 3), ('rgb', 'u1', 3), ('score', 'u1')])


def observations(stream, wanted, scales, offsets):
    """Read the OpenMVS 355 Interface.h v7 stream. IDs index the image vector, not input order."""

    def length():
        return struct.unpack('<Q', stream.read(8))[0]

    def string():
        size = length()
        if size > 65536:
            raise ValueError('Bad MVS string')
        return stream.read(size).decode()

    if stream.read(12) != struct.pack('<4sII', b'MVSI', 7, 0):
        raise ValueError('Unsupported OpenMVS archive')
    for _ in range(length()):
        string()
        for _ in range(length()):
            string()
            string()
            stream.seek(8 + 21 * 8, 1)
        stream.seek(length() * 12 * 8, 1)
    names = []
    for _ in range(length()):
        file = Path(string()).name
        m = re.fullmatch(r'(frame-\d+\.jpg)(?:\.tiff?)?', file, re.I)
        names.append(m[1] if m else None)
        string()
        stream.seek(28, 1)
        stream.seek(length() * 24, 1)
    if len(set(names)) != len(names) or None in names:
        raise ValueError('Unknown camera identifiers')
    sx, sy, sz = map(float, scales)
    dx, dy, dz = map(float, offsets)
    result = {}
    vertex = struct.Struct('<fffQ')
    for _ in range(length()):
        x, y, z, count = vertex.unpack(stream.read(20))
        if count > len(names):
            raise ValueError('Invalid view count')
        key = (round((x + dx) / sx), round((y + dy) / sy), round((z + dz) / sz))
        idx = wanted.get(key)
        raw = stream.read(count * 8)
        if idx is not None:
            views = [names[i] for i, _ in struct.iter_unpack('<If', raw)]
            result[idx] = views if idx not in result and len(set(views)) >= 2 else []
    return {i: v for i, v in result.items() if v}


def trace(folder, keys, header):
    base = folder / 'opensfm/undistorted/openmvs'
    origin = (folder / 'odm_georeferencing/coords.txt').read_text().splitlines()[1]
    offset = np.array([*map(float, origin.split()), 0]) - header.offsets
    wanted = {}
    for i, key in enumerate(map(tuple, keys)):
        wanted[key] = None if key in wanted else i
    archive = base / 'scene_dense_dense_filtered.mvs'
    with tempfile.TemporaryDirectory(dir=folder) as work:
        if not archive.exists():
            # Unfiltered dense scenes are normally compressed Boost archives.
            scene = base / 'scene_dense.mvs'
            if not scene.exists():
                return {}
            subprocess.run(
                [
                    os.getenv('ATLAS_DENSIFY', '/code/SuperBuild/install/bin/DensifyPointCloud'),
                    str(scene),
                    '-o',
                    str(Path(work) / 'atlas.mvs'),
                    '-w',
                    work,
                    '--export-number-views',
                    '-1',
                    '--archive-type',
                    '-1',
                    '--cuda-device',
                    '-2',
                    '-v',
                    '0',
                ],
                check=True,
                timeout=600,
                stdout=subprocess.DEVNULL,
            )
            archive = Path(work) / 'atlas_1views.mvs'
        with archive.open('rb') as f:
            return observations(f, wanted, header.scales, offset)


def build(folder, trace_views=False):
    """Cache stable sample IDs and full-length density scores on disk, chunking LAZ I/O."""
    meta = folder / 'review.json'
    if meta.exists():
        data = json.loads(meta.read_text())
        if trace_views and data.get('traceStatus') == 'pending':
            _populate_sources(folder, data)
        return data
    with laspy.open(folder / PRODUCTS['cloud']) as src:
        h = src.header
        n = h.point_count
        if not 2 <= n < 2**32:
            raise ValueError('Review requires 2 to 4,294,967,295 points.')
        center = (h.mins + h.maxs) / 2
        coords = np.memmap(folder / 'coordinates.tmp', dtype='<f4', mode='w+', shape=(n, 3))
        sample = np.zeros(min(SAMPLE, n), dtype=POINT)
        idx = np.linspace(0, n - 1, len(sample), dtype=np.int64)
        sample['index'] = idx
        keys = np.empty((len(idx), 3), dtype=np.int64)
        start = 0
        for chunk in src.chunk_iterator(BLOCK):
            end = start + len(chunk)
            a, b = idx.searchsorted([start, end])
            sel = idx[a:b] - start
            for col, axis in enumerate('XYZ'):
                vals = chunk[axis]
                coords[start:end, col] = vals * h.scales[col] + (h.offsets[col] - center[col])
                keys[a:b, col] = vals[sel]
            for col, channel in enumerate(('red', 'green', 'blue')):
                sample['rgb'][a:b, col] = (
                    chunk[channel][sel] >> (8 if chunk[channel].max() > 255 else 0)
                    if channel in h.point_format.dimension_names
                    else 200
                )
            start = end
    # Neighbour distances against a bounded, deterministic reference for very large jobs.
    ref = (
        coords
        if n <= 3000000
        else coords[np.random.default_rng(32).choice(n, 3000000, replace=False)]
    )
    tree = cKDTree(ref)
    dist = np.memmap(folder / 'distance.tmp', dtype='<f4', mode='w+', shape=n)
    for i in range(0, n, BLOCK):
        ds = tree.query(coords[i : i + BLOCK], k=min(9, len(ref)), workers=2)[0]
        dist[i : i + BLOCK] = ds[:, 1:].mean(axis=1)
    med = np.median(dist[idx])
    spread = max(1.4826 * np.median(abs(dist[idx] - med)), med * 0.12, 1e-6)
    scores = np.memmap(folder / 'density.bin', dtype='u1', mode='w+', shape=n)
    for i in range(0, n, BLOCK):
        scores[i : i + BLOCK] = np.clip((dist[i : i + BLOCK] - med) / spread * 10, 0, 255)
    scores.flush()
    sample['xyz'] = coords[idx]
    sample['score'] = scores[idx]
    sample.tofile(folder / 'points.bin')
    del coords, dist, tree, ref
    for name in ('coordinates.tmp', 'distance.tmp'):
        (folder / name).unlink(missing_ok=True)
    # Fast path: use an existing filtered OpenMVS archive immediately; defer slow DensifyPointCloud.
    filtered = folder / 'opensfm/undistorted/openmvs/scene_dense_dense_filtered.mvs'
    dense = folder / 'opensfm/undistorted/openmvs/scene_dense.mvs'
    trace_status = 'unavailable'
    matches = {}
    if filtered.exists() or (trace_views and dense.exists()):
        try:
            matches = trace(folder, keys, h)
            trace_status = 'ready'
        except (
            OSError,
            IndexError,
            ValueError,
            struct.error,
            subprocess.SubprocessError,
            OverflowError,
        ):
            matches = {}
            trace_status = 'unavailable'
    elif dense.exists():
        trace_status = 'pending'
    (folder / 'sources.json').write_text(json.dumps(matches))
    data = dict(
        total=n,
        count=len(sample),
        linked=len(matches),
        traceStatus=trace_status,
        center=center.tolist(),
        span=(h.maxs - h.mins).tolist(),
    )
    tmp = meta.with_suffix('.tmp')
    tmp.write_text(json.dumps(data))
    tmp.replace(meta)
    return data


def _populate_sources(folder, meta):
    """Run deferred OpenMVS view extraction for a cached point cloud preview."""
    sample = np.memmap(folder / 'points.bin', dtype=POINT, mode='r')
    with laspy.open(folder / PRODUCTS['cloud']) as src:
        h = src.header
        idx = sample['index'].astype(np.int64)
        keys = np.empty((len(idx), 3), dtype=np.int64)
        start = 0
        for chunk in src.chunk_iterator(BLOCK):
            end = start + len(chunk)
            a, b = idx.searchsorted([start, end])
            sel = idx[a:b] - start
            for col, axis in enumerate('XYZ'):
                keys[a:b, col] = chunk[axis][sel]
            start = end
    try:
        matches = trace(folder, keys, h)
        meta['traceStatus'] = 'ready'
    except (
        OSError,
        IndexError,
        ValueError,
        struct.error,
        subprocess.SubprocessError,
        OverflowError,
    ):
        matches = {}
        meta['traceStatus'] = 'unavailable'
    meta['linked'] = len(matches)
    (folder / 'sources.json').write_text(json.dumps(matches))
    meta_path = folder / 'review.json'
    tmp = meta_path.with_suffix('.tmp')
    tmp.write_text(json.dumps(meta))
    tmp.replace(meta_path)


def save_recipe(folder, recipe):
    """Persist a point-cloud edit recipe alongside the survey run on disk."""
    threshold = int(recipe.get('threshold', 45))
    low = recipe.get('low')
    high = recipe.get('high')
    strokes = recipe.get('strokes') or []
    if not (0 <= threshold <= 256):
        raise ValueError('Invalid noise threshold.')
    clean_recipe = {
        'threshold': threshold,
        'low': float(low) if low is not None else None,
        'high': float(high) if high is not None else None,
        'strokes': [
            {'i': int(s['i']), 'r': float(s['r']), 'keep': bool(s['keep'])}
            for s in strokes
        ],
    }
    if clean_recipe['low'] is not None and clean_recipe['high'] is not None:
        if clean_recipe['low'] > clean_recipe['high']:
            raise ValueError('Min Z must be less than or equal to Max Z.')
    dest = folder / 'edit-recipe.json'
    tmp = dest.with_suffix('.tmp')
    tmp.write_text(json.dumps(clean_recipe), encoding='utf8')
    tmp.replace(dest)
    return clean_recipe


def load_recipe(folder):
    """Load a saved point-cloud edit recipe if present."""
    path = folder / 'edit-recipe.json'
    if not path.exists():
        return None
    return json.loads(path.read_text(encoding='utf8'))


def pick(folder, index, epsg):
    meta = build(folder)
    if not 0 <= index < meta['count']:
        raise ValueError('Invalid point.')
    pt = np.memmap(folder / 'points.bin', dtype=POINT, mode='r')[index]
    xyz = pt['xyz'] + np.array(meta['center'])
    gps = None
    if epsg:
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(int(epsg))
        target = osr.SpatialReference()
        target.ImportFromEPSG(4326)
        target.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        gps = osr.CoordinateTransformation(crs, target).TransformPoint(*xyz)[:2]
    return {
        'xyz': xyz.tolist(),
        'gps': gps,
        'files': json.loads((folder / 'sources.json').read_text()).get(str(index), []),
    }


def clean(folder, recipe):
    """Evaluate masks on every original point. Never rewrite source data."""
    meta = build(folder)
    threshold = int(recipe['threshold'])
    low, high = [
        float(recipe[k]) if recipe.get(k) is not None else d
        for k, d in [('low', -math.inf), ('high', math.inf)]
    ]
    if not (0 <= threshold <= 256 and low <= high):
        raise ValueError('Check the noise and height limits.')
    scores = np.memmap(folder / 'density.bin', dtype='u1', mode='r')
    sample = np.memmap(folder / 'points.bin', dtype=POINT, mode='r')
    strokes = []
    for op in recipe['strokes']:
        index = int(op['i'])
        radius = float(op['r'])
        if not 0 <= index < len(sample) or not 0 <= radius <= 100:
            raise ValueError('Invalid brush.')
        pt = sample[index]
        strokes.append((int(pt['index']), pt['xyz'], radius, bool(op['keep'])))
    dest = folder / 'cleaned.laz'
    with tempfile.TemporaryDirectory(dir=folder) as work:
        out = Path(work) / dest.name
        start = kept = 0
        with (
            laspy.open(folder / PRODUCTS['cloud']) as src,
            laspy.open(out, mode='w', header=src.header) as dst,
        ):
            for pts in src.chunk_iterator(BLOCK):
                end = start + len(pts)
                xyz = np.column_stack((pts.x, pts.y, pts.z))
                mask = (
                    (scores[start:end].astype('i2') < threshold)
                    & (xyz[:, 2] >= low)
                    & (xyz[:, 2] <= high)
                )
                rel = (xyz - meta['center']).astype('f4')
                for idx, center, radius, keep in strokes:
                    if radius:
                        mask[np.sum((rel - center) ** 2, axis=1) <= radius**2] = keep
                    elif start <= idx < end:
                        mask[idx - start] = keep
                kept += int(mask.sum())
                dst.write_points(pts[mask])
                start = end
        if not kept:
            raise ValueError('No points would remain. Widen the filters.')
        out.replace(dest)
    return {'kept': kept, 'removed': start - kept}
