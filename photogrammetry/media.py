"""Stream camera media into a private survey. Only extracted JPEGs enter ODM."""

import bisect
import hashlib
import math
import os
import re
import shutil
from pathlib import Path

import cv2
from PIL import Image, ImageOps, TiffImagePlugin
from engine import inspect_photo

VIDEO = {'.mov', '.mp4', '.m4v', '.avi', '.webm', '.mkv'}
os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'protocol_whitelist;file'


def sidecar(project, name):
    key = hashlib.sha256(str(Path(name).with_suffix('')).casefold().encode()).hexdigest()
    return project / (key + '.srt')


def _sidecar_basename(project, name):
    key = hashlib.sha256(Path(name).stem.casefold().encode()).hexdigest()
    return project / ('base-' + key + '.srt')


def resolve_sidecar(project, name):
    """Match an SRT sidecar by relative path first, then by filename stem."""
    exact = sidecar(project, name)
    if exact.exists():
        return exact
    return _sidecar_basename(project, name)


def telemetry(path):
    """Read explicit DJI WGS84 latitude and longitude fields. Never assume relative height."""
    if not path.exists():
        return [], []
    if path.stat().st_size > 64 * 1024**2:
        raise ValueError('Subtitle file exceeds 64 MiB.')
    rows = []
    for block in re.split(r'\n\s*\n', path.read_text(encoding='utf-8-sig', errors='replace')):
        t = re.search(r'(\d+):(\d+):(\d+)[,.](\d{3})\s*-->', block)
        fields = dict(
            re.findall(r'\b(latitude|longitude|abs_alt|rel_alt)\s*:\s*([-+]?\d+(?:\.\d+)?)', block.lower())
        )
        if not t or not {'latitude', 'longitude'} <= fields.keys():
            continue
        x, y = float(fields['longitude']), float(fields['latitude'])
        if abs(x) > 180 or abs(y) > 85 or (x == 0 and y == 0):
            continue
        h, m, s, ms = map(int, t.groups())
        rows.append(
            (h * 3600 + m * 60 + s + ms / 1000, (x, y, float(fields.get('abs_alt', 'nan'))))
        )
    rows.sort(key=lambda r: r[0])
    return [r[0] for r in rows], [r[1] for r in rows]


def gps_at(track, sec):
    times, positions = track
    i = bisect.bisect_left(times, sec)
    if not times:
        return None
    j = min(range(max(i - 1, 0), min(i + 1, len(times))), key=lambda n: abs(times[n] - sec))
    if abs(times[j] - sec) > 0.6:
        return None
    x, y, z = positions[j]
    rational = TiffImagePlugin.IFDRational

    def dms(v):
        seconds = round(abs(v) * 3600 * 10000)
        return (
            rational(seconds // 36000000),
            rational(seconds // 600000 % 60),
            rational(seconds % 600000, 10000),
        )

    exif = Image.Exif()
    gps = {1: 'N' if y >= 0 else 'S', 2: dms(y), 3: 'E' if x >= 0 else 'W', 4: dms(x)}
    if math.isfinite(z) and abs(z) < 20000:
        gps.update({5: bytes([int(z < 0)]), 6: rational(round(abs(z) * 100), 100)})
    exif[34853] = gps
    return exif


def frames(path, track, interval):
    with path.open('rb') as stream:
        header = stream.read(16)
    if not (
        header[4:8] in (b'ftyp', b'moov', b'wide', b'mdat')
        or header.startswith(b'\x1aE\xdf\xa3')
        or header[8:12] == b'AVI '
    ):
        raise ValueError('Unsupported video container.')
    if not 0.5 <= interval <= 60:
        raise ValueError('Choose an interval from 0.5 to 60 seconds.')
    cap = cv2.VideoCapture(str(path), cv2.CAP_FFMPEG)
    try:
        fps = cap.get(cv2.CAP_PROP_FPS)
        if not cap.isOpened() or not 0.1 <= fps <= 1000:
            raise ValueError('Cannot decode video. Try H.264 MP4.')
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        i = 0
        while True:
            best = None
            for n in range(min(5, max(1, round(fps * interval)))):
                ok, frame = cap.read()
                if not ok:
                    break
                seconds = cap.get(cv2.CAP_PROP_POS_MSEC) / 1000
                if not math.isfinite(seconds) or (seconds <= 0 and i + n):
                    seconds = (i + n) / fps
                gray = cv2.cvtColor(cv2.resize(frame, (480, 270)), cv2.COLOR_BGR2GRAY)
                score = cv2.Laplacian(gray, cv2.CV_32F).var()
                if best is None or score > best[0]:
                    best = score, frame, seconds
            if best is None:
                if not i or (total and total - i > max(10, fps)):
                    raise ValueError('Video ended unexpectedly. Check the recording.')
                break
            _, frame, seconds = best
            target = path.with_suffix('.jpg')
            exif = gps_at(track, seconds)
            Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)).save(
                target, quality=95, exif=exif or b''
            )
            yield target, round(seconds, 3)
            step = max(1, round(fps * interval))
            for _ in range(step - min(5, step)):
                if not cap.grab():
                    return
            i += step
    finally:
        cap.release()


def ingest(project, temp, name, interval, state, staging):
    ext = Path(name).suffix.lower()
    if ext == '.srt':
        times, _ = telemetry(temp)
        if not times:
            raise ValueError('No timed DJI latitude and longitude fields found.')
        exact = sidecar(project, name)
        temp.replace(exact)
        base = _sidecar_basename(project, name)
        try:
            if base.exists():
                base.unlink()
            os.link(exact, base)
        except OSError:
            shutil.copyfile(exact, base)
        return {'positions': len(times), 'added': 0, 'srt': True}
    sources = (
        frames(temp, telemetry(resolve_sidecar(project, name)), interval)
        if ext in VIDEO
        else [(temp, None)]
    )
    seen = {p['digest'] for p in state['photos']}
    added = []
    skipped = 0
    for source, sec in sources:
        if shutil.disk_usage(project).free < 64 * 1024**2:
            raise ValueError('Free local storage before importing more media.')
        try:
            photo = inspect_photo(source)
        except Exception as exc:
            raise ValueError('Unreadable JPEG or camera metadata.') from exc
        if photo['digest'] in seen:
            skipped += 1
            continue
        seen.add(photo['digest'])
        filename = f'frame-{len(state["photos"]) + len(added) + 1:06}.jpg'
        photo.update(file=filename, name=name, seconds=sec)
        source.replace(staging / filename)
        added.append(photo)
    for photo in added:
        (staging / photo['file']).replace(project / 'images' / photo['file'])
    state['photos'].extend(added)
    return {
        **(added[0] if len(added) == 1 else {}),
        'added': len(added),
        'duplicate': not added,
        'skipped': skipped,
    }


def thumbnail(project, file):
    source = project / 'images' / file
    dest = project / 'thumbs' / file
    if not dest.exists():
        dest.parent.mkdir(exist_ok=True)
        with Image.open(source) as im:
            im.draft('RGB', (360, 240))
            im.thumbnail((360, 240))
            ImageOps.exif_transpose(im).convert('RGB').save(dest, quality=83)
    return dest
