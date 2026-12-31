"""Single-user Field Atlas service. Publish only to loopback."""

import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import threading
import tempfile
import media
import review
import alignment
import time
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit, unquote

from engine import (
    PRODUCTS,
    check_flight,
    collect,
    clip_to_boundary,
    flight_summary,
    has_control,
    parse_progress,
    prepare,
    validate_boundary,
)

ROOT = Path(os.environ.get('ATLAS_DATA', '/data')).resolve()
STATIC = Path(__file__).resolve().parent / 'static'
LOCK = threading.RLock()
ACTIVE = {}
IMPORTING = set()
RUN_LOCKS = {}

EXTRA_FILES = {
    'points': 'points.bin',
    'cleaned': 'cleaned.laz',
    'reference': 'reference.jpg',
    'alignment': 'alignment.json',
    'alignedmap': 'ortho.tif',
    'alignedcloud': 'cloud.laz',
    'alignedsurface': 'surface.tif',
    'placement': 'placement.json',
    'pgw': 'preview.pgw',
    'registration': 'registration.json',
    'dsmpreview': 'dsm-preview.png',
    'orthoclipped': 'ortho-clipped.tif',
    'surfaceclipped': 'surface-clipped.tif',
    'recipe': 'edit-recipe.json',
}


def run_lock(folder):
    key = str(folder)
    with LOCK:
        lock = RUN_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            RUN_LOCKS[key] = lock
        return lock


def included(state):
    return [p for p in state['photos'] if not p.get('excluded')]


def directory(project, mode, run):
    return project / run.get('dir', mode)


def editable(project):
    if project in IMPORTING or ACTIVE.get('project') == project:
        raise ValueError('Wait for the current import or processing run to finish.')


def reselect(state):
    selected = [p['file'] for p in included(state)]
    for run in state['runs'].values():
        run['stale'] = selected != run.get('inputs')


def folder_bytes(path):
    if not path.exists():
        return 0
    total = 0
    for item in path.rglob('*'):
        if item.is_file() and not item.is_symlink():
            try:
                total += item.stat().st_size
            except OSError:
                pass
    return total


def scan_extras(folder):
    extras = {}
    for key, filename in EXTRA_FILES.items():
        path = folder / filename
        if path.exists():
            try:
                extras[key] = path.stat().st_size
            except OSError:
                pass
    return extras


LIMIT = 80 * 1024 * 1024
MODES = ('quick', 'ortho', 'full')


def write(project, state):
    temp = project / 'state.tmp'
    temp.write_text(json.dumps(state, allow_nan=False), encoding='utf8')
    temp.replace(project / 'state.json')


def read(project):
    return json.loads((project / 'state.json').read_text(encoding='utf8'))


def restore():
    ROOT.mkdir(parents=True, exist_ok=True)
    for file in ROOT.glob('*/state.json'):
        state = read(file.parent)
        for run in state['runs'].values():
            if run['status'] == 'running':
                run.update(status='interrupted', ended=time.time())
        write(file.parent, state)


def log_tail(folder):
    path = folder / 'process.log'
    if not path.exists():
        return ''
    with path.open('rb') as stream:
        stream.seek(max(0, path.stat().st_size - 5000))
        text = stream.read().decode('utf8', 'replace')
    return re.sub(r'\x1b\[[0-9;]*m', '', text).strip()


def view(project):
    state = read(project)
    sel = included(state)
    state['diagnostics'] = flight_summary(
        sel, planned_height=state.get('height'), fov_deg=state.get('fov', 82.1)
    )
    state['errors'], state['warnings'] = check_flight(sel, diagnostics=state['diagnostics'])
    state['positioned'] = has_control(sel)
    active_dirs = set()
    for run_id, run in state['runs'].items():
        folder = directory(project, run_id, run)
        active_dirs.add(folder.parent.resolve() if folder.parent.name != project.name else folder.resolve())
        run['log'] = log_tail(folder)
        run['progress'] = parse_progress(run['log'], run_id)
        run['extras'] = scan_extras(folder)
        if 'alignment' in run['extras']:
            try:
                run['alignmentMeta'] = json.loads((folder / 'alignment.json').read_text(encoding='utf8'))
            except (OSError, ValueError):
                pass
    versions_dir = project / 'versions'
    archive_bytes = 0
    if ACTIVE.get('project') != project and versions_dir.exists():
        for child in versions_dir.iterdir():
            if child.is_dir() and child.resolve() not in active_dirs:
                archive_bytes += folder_bytes(child)
    state['archiveBytes'] = archive_bytes
    state['free'] = shutil.disk_usage(ROOT).free
    state['busy'] = bool(ACTIVE) or project in IMPORTING
    state['activeMode'] = ACTIVE.get('mode') if ACTIVE.get('project') == project else None
    return state


def process(project, mode, folder, inputs, options=None):
    options = options or {}
    result = {'status': 'failed', 'mode': mode}
    try:
        photos = included(read(project))
        command = prepare(project, mode, set(inputs), folder.parent, options=options, photos=photos)
        with (folder / 'process.log').open('ab') as log:
            with LOCK:
                if ACTIVE['cancel']:
                    return
                proc = subprocess.Popen(
                    command,
                    stdout=log,
                    stderr=subprocess.STDOUT,
                    start_new_session=True,
                    env={**os.environ, 'PYTHONUNBUFFERED': '1'},
                )
                ACTIVE['proc'] = proc
            code = proc.wait()
        if code:
            tail = log_tail(folder).lower()
            if 'no space left' in tail:
                hint = 'Free disk space before retrying.'
            elif 'reconstruct' in tail or 'matches' in tail:
                hint = 'Check overlap. Remove blurry frames and add photos bridging gaps.'
            else:
                hint = 'Expand the processing log for details.'
            result['errors'] = [f'Processing stopped (code {code}). {hint}']
        else:
            state_snap = read(project)
            result.update(collect(folder, boundary=state_snap.get('boundary'), positioned=has_control(photos)))
            result['status'] = 'partial' if result['errors'] else 'complete'
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as exc:
        result['errors'] = [str(exc)]
    finally:
        with LOCK:
            try:
                if ACTIVE['cancel']:
                    result = {'status': 'stopped'}
                state = read(project)
                state['runs'][mode].update(
                    result,
                    ended=time.time(),
                    plannedHeightMetres=state['height'],
                    inputCount=len(inputs),
                )
                write(project, state)
            finally:
                ACTIVE.clear()


def apply_options(state, data):
    if 'fov' in data:
        fov = float(data['fov'])
        if not 15 <= fov <= 150:
            raise ValueError('Diagonal FOV must be between 15° and 150°.')
        state['fov'] = fov
    if 'resolution' in data:
        res = data['resolution']
        if res != 'auto':
            res = float(res)
            if not 0.5 <= res <= 50:
                raise ValueError('Resolution must be between 0.5 and 50 cm/px.')
        state['resolution'] = res
    if 'autoBoundary' in data:
        state['autoBoundary'] = bool(data['autoBoundary'])


def same_options(run, opts):
    saved = run.get('options') or {}
    old, new = saved.get('resolution', 'auto'), opts['resolution']
    if old != 'auto' and new != 'auto':
        old, new = float(old), float(new)
    return old == new and bool(saved.get('autoBoundary')) == opts['autoBoundary']


def start(project, mode, options=None):
    options = options or {}
    state = read(project)
    editable(project)
    errors, _ = check_flight(included(state), planned_height=state.get('height'))
    if errors:
        raise ValueError(' '.join(errors))
    if mode == 'full' and not has_control(included(state)):
        raise ValueError('Choose Orthophoto or Quick preview to stitch without GPS.')
    if ACTIVE:
        raise ValueError('Another reconstruction is running.')
    apply_options(state, options)
    located = has_control(included(state))
    run_opts = {
        'resolution': state.get('resolution', 'auto') if located else 'auto',
        'autoBoundary': bool(state.get('autoBoundary')) if located else False,
    }
    previous = state['runs'].get(mode)
    if (
        previous
        and previous['status'] == 'complete'
        and not previous.get('stale')
        and same_options(previous, run_opts)
    ):
        raise ValueError('This output is already available.')
    if previous:
        state.setdefault('archive', []).append(dict(previous, mode=mode))
    inputs = [p['file'] for p in included(state)]
    folder = project / 'versions' / uuid.uuid4().hex / mode
    state['runs'][mode] = {
        'status': 'running',
        'started': time.time(),
        'dir': str(folder.relative_to(project)),
        'inputs': inputs,
        'boundary': state.get('boundary') if located else None,
        'options': run_opts,
    }
    write(project, state)
    ACTIVE.update(project=project, mode=mode, cancel=False)
    threading.Thread(
        target=process, args=(project, mode, folder, inputs, run_opts), daemon=True
    ).start()


def stop(project, mode):
    if ACTIVE.get('project') != project or ACTIVE.get('mode') != mode:
        raise ValueError('No matching active run.')
    ACTIVE['cancel'] = True
    proc = ACTIVE.get('proc')
    if proc and proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass


class Handler(BaseHTTPRequestHandler):
    def reply(self, status, payload=None, path=None, download=False):
        if path:
            size = path.stat().st_size
            mime = mimetypes.guess_type(path.name)[0] or 'application/octet-stream'
        else:
            data = json.dumps(payload).encode()
            size = len(data)
            mime = 'application/json'
        self.send_response(status)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(size))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.send_header(
            'Content-Security-Policy',
            "default-src 'self'; script-src 'self'; img-src 'self' blob: data: https://tile.openstreetmap.org; "
            "connect-src 'self' https://tile.openstreetmap.org; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'",
        )
        if download:
            self.send_header('Content-Disposition', f'attachment; filename="{path.name}"')
        self.end_headers()
        if path:
            with path.open('rb') as file:
                shutil.copyfileobj(file, self.wfile, 256 * 1024)
        else:
            self.wfile.write(data)

    def upload(self, project, length):
        name = unquote(self.headers.get('X-Name', 'photo.jpg'))[:512]
        ext = Path(name).suffix.lower()
        if length <= 0 or (ext not in media.VIDEO and length > LIMIT):
            raise ValueError('Choose nonempty media. JPEGs must be under 80 MiB.')
        if length + 64 * 1024**2 > shutil.disk_usage(project).free:
            raise ValueError('Insufficient free disk space.')
        with LOCK:
            editable(project)
            state = read(project)
            IMPORTING.add(project)
        try:
            with tempfile.TemporaryDirectory(dir=project) as work:
                temp = Path(work) / ('source' + (ext if ext in media.VIDEO else '.part'))
                with temp.open('wb') as stream:
                    while length:
                        chunk = self.rfile.read(min(1024 * 1024, length))
                        if not chunk:
                            raise ValueError('Upload interrupted.')
                        stream.write(chunk)
                        length -= len(chunk)
                result = media.ingest(
                    project, temp, name, float(self.headers.get('X-Interval', 2)), state, Path(work)
                )
                with LOCK:
                    reselect(state)
                    write(project, state)
            self.reply(200 if result.get('duplicate') else 201, result)
        finally:
            with LOCK:
                IMPORTING.discard(project)

    def options(self):
        size = int(self.headers.get('Content-Length', 0))
        if not 0 < size <= 16 * 1024**2:
            raise ValueError('Invalid request size.')
        data = json.loads(self.rfile.read(size))
        if not isinstance(data, dict):
            raise ValueError('Invalid request.')
        return data

    def analyze(self, folder, run, key, data):
        if data.get('started') != run.get('started') or run.get('status') not in (
            'complete',
            'partial',
        ):
            raise ValueError('The active run changed. Reload this survey.')
        files = run['files']
        if key in ('review', 'trace', 'pick', 'clean', 'recipe') and 'cloud' in files:
            if key == 'review':
                return review.build(folder, trace_views=False)
            if key == 'trace':
                return review.build(folder, trace_views=True)
            if key == 'pick':
                return review.pick(
                    folder, int(data['index']), run['info'].get('ortho', {}).get('epsg')
                )
            if key == 'recipe':
                return review.save_recipe(folder, data.get('recipe') or {})
            return review.clean(folder, data)
        if 'preview' in files and 'ortho' in files:
            if key == 'compare':
                return alignment.compare(folder, run['info'])
            if key == 'align':
                alignment.aligned(folder, run)
                return {'ready': True}
        raise FileNotFoundError

    def bundle(self, folder, run, state=None):
        """Stream ZIP64 without duplicating multi-gigabyte products on disk."""
        self.send_response(200)
        self.send_header('Content-Type', 'application/zip')
        self.send_header(
            'Content-Disposition', f'attachment; filename="field-atlas-{folder.name}.zip"'
        )
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Cross-Origin-Resource-Policy', 'same-origin')
        self.end_headers()
        with zipfile.ZipFile(self.wfile, 'w', allowZip64=True) as archive:
            for key in run['files']:
                path = folder / PRODUCTS[key]
                if path.exists():
                    archive.write(path, path.name)
            for key in run.get('info', {}).get('clipped', {}):
                path = folder / EXTRA_FILES[key + 'clipped']
                if path.is_file():
                    archive.write(path, path.name)
            archive.writestr('survey.json', json.dumps(run, indent=2))
            if state is not None:
                members = set(run.get('inputs', []))
                evidence = {
                    'schema': 'field-atlas.evidence/1',
                    'project': state.get('name'),
                    'plannedHeightMetres': run.get('plannedHeightMetres', state.get('height')),
                    'boundary': run.get('boundary') if run.get('info', {}).get('clipped') else None,
                    'georeferenced': run.get('info', {}).get('georeferenced'),
                    'inputs': run.get('inputs', []),
                    'photos': [
                        {
                            k: p[k]
                            for k in (
                                'file',
                                'name',
                                'digest',
                                'point',
                                'alt',
                                'relAlt',
                                'pitch',
                                'yaw',
                                'captured',
                                'size',
                                'sharpness',
                                'gpsSource',
                                'seconds',
                            )
                            if k in p
                        }
                        for p in state.get('photos', [])
                        if 'inputs' not in run or p['file'] in members
                    ],
                }
                archive.writestr('evidence.json', json.dumps(evidence, indent=2))

    def route(self):
        host = self.headers.get('Host')
        if host not in ('127.0.0.1:8732', 'localhost:8732'):
            return self.reply(403, {'error': 'Use the local Field Atlas address.'})
        if self.headers.get('Origin', 'http://' + host) != 'http://' + host:
            return self.reply(403, {'error': 'Local requests only.'})
        path = urlsplit(self.path).path
        post = self.command == 'POST'
        if post and self.headers.get('X-Atlas') != 'local':
            return self.reply(403, {'error': 'Use the local interface.'})
        if not post and path in (
            '/',
            '/app.js',
            '/exif.js',
            '/editor.js',
            '/editor.css',
            '/style.css',
            '/deck.min.js',
        ):
            return self.reply(200, path=STATIC / (path[1:] or 'index.html'))
        if path == '/api':
            if not post:
                with LOCK:
                    projects = []
                    for file in ROOT.glob('*/state.json'):
                        state = read(file.parent)
                        runs = state.get('runs', {})
                        active_mode = (
                            ACTIVE.get('mode') if ACTIVE.get('project') == file.parent else None
                        )
                        status = (
                            'running'
                            if active_mode
                            else (
                                'complete'
                                if any(r.get('status') == 'complete' for r in runs.values())
                                else (
                                    'failed'
                                    if any(
                                        r.get('status') in ('failed', 'interrupted')
                                        for r in runs.values()
                                    )
                                    else 'draft'
                                )
                            )
                        )
                        projects.append(
                            {
                                'id': state['id'],
                                'name': state['name'],
                                'created': state['created'],
                                'height': state.get('height'),
                                'photoCount': len(state.get('photos', [])),
                                'hasOrtho': any(
                                    r.get('files', {}).get('ortho') for r in runs.values()
                                ),
                                'status': status,
                                'activeMode': active_mode,
                            }
                        )
                return self.reply(200, sorted(projects, key=lambda p: -p['created']))
            length = int(self.headers.get('Content-Length', 0))
            if not 0 < length <= 4096:
                raise ValueError('Invalid project details.')
            options = json.loads(self.rfile.read(length))
            name = str(options['name']).strip()
            height = float(options['height'])
            if not name or len(name) > 80 or not 1 <= height <= 500:
                raise ValueError('Check survey name and height.')
            project = ROOT / uuid.uuid4().hex
            state = {
                'id': project.name,
                'name': name,
                'created': time.time(),
                'height': height,
                'photos': [],
                'runs': {},
            }
            apply_options(state, options)
            (project / 'images').mkdir(parents=True)
            write(project, state)
            return self.reply(201, state)
        image = re.fullmatch(r'/api/([a-f0-9]{32})/(thumb|original)/(frame-\d+\.jpg)', path)
        if not post and image:
            survey, kind, file = image.groups()
            project = ROOT / survey
            with LOCK:
                output = (
                    media.thumbnail(project, file) if kind == 'thumb' else project / 'images' / file
                )
            return self.reply(200, path=output)
        match = re.fullmatch(r'/api/([a-f0-9]{32})(?:/([a-z]+)(?:/([a-z]+))?)?', path)
        if not match:
            raise FileNotFoundError
        survey, action, key = match.groups()
        project = ROOT / survey
        if post and action == 'photo' and not key:
            return self.upload(project, int(self.headers.get('Content-Length', 0)))
        if post and action == 'settings' and not key:
            data = self.options()
            with LOCK:
                editable(project)
                state = read(project)
                if 'name' in data:
                    name = str(data['name']).strip()
                    if not name or len(name) > 80:
                        raise ValueError('Survey name must be 1 to 80 characters.')
                    state['name'] = name
                if 'height' in data:
                    h = float(data['height'])
                    if not 1 <= h <= 500:
                        raise ValueError('Height must be between 1 and 500 metres.')
                    state['height'] = h
                apply_options(state, data)
                if 'boundary' in data:
                    state['boundary'] = (
                        None if data['boundary'] is None else validate_boundary(data['boundary'])
                    )
                write(project, state)
                return self.reply(200, view(project))
        if post and action == 'delete' and not key:
            with LOCK:
                editable(project)
                if not (project / 'state.json').exists():
                    raise FileNotFoundError
                shutil.rmtree(project)
                return self.reply(200, {'deleted': survey})
        if post and action == 'prune' and not key:
            with LOCK:
                editable(project)
                state = read(project)
                active_dirs = {
                    (directory(project, rid, r).parent).resolve()
                    for rid, r in state['runs'].items()
                    if directory(project, rid, r).parent != project
                }
                removed = 0
                freed = 0
                versions = project / 'versions'
                if versions.exists():
                    for child in list(versions.iterdir()):
                        if child.is_dir() and child.resolve() not in active_dirs:
                            freed += folder_bytes(child)
                            shutil.rmtree(child, ignore_errors=True)
                            removed += 1
                state['archive'] = []
                write(project, state)
                resp = view(project)
                resp['pruned'] = {'runs': removed, 'bytes': freed}
                return self.reply(200, resp)
        if post and action in MODES and key == 'clip':
            data = self.options()
            with LOCK:
                editable(project)
                state = read(project)
                run = state['runs'][action]
                if (data.get('started') != run.get('started') or run.get('stale')
                        or not state.get('boundary') or 'ortho' not in run.get('files', {})):
                    raise ValueError('Select a mapped survey and a polygon first.')
                folder = directory(project, action, run)
                IMPORTING.add(project)
            try:
                with run_lock(folder):
                    sizes = clip_to_boundary(folder, state['boundary'])
                with LOCK:
                    run['info']['clipped'] = sizes
                    run['info'].pop('clipError', None)
                    run['boundary'] = state['boundary']
                    write(project, state)
                return self.reply(200, {'clipped': sizes})
            finally:
                with LOCK:
                    IMPORTING.discard(project)
        if post and action in MODES:
            data = self.options()
            with LOCK:
                run = read(project)['runs'][action]
                folder = directory(project, action, run)
            if key == 'compare':
                # Avoid holding any lock during external USGS imagery requests.
                result = self.analyze(folder, run, key, data)
            else:
                with run_lock(folder):
                    result = self.analyze(folder, run, key, data)
            return self.reply(200, result)
        if post and action == 'selection':
            data = self.options()
            with LOCK:
                editable(project)
                state = read(project)
                files = set(data['files'])
                if not files.issubset({p['file'] for p in state['photos']}):
                    raise ValueError('Unknown photo.')
                for photo in state['photos']:
                    if photo['file'] in files:
                        photo['excluded'] = bool(data['excluded'])
                reselect(state)
                write(project, state)
                return self.reply(200, view(project))
        with LOCK:
            if post and action in ('start', 'stop') and key in MODES:
                if action == 'start':
                    opts = self.options() if int(self.headers.get('Content-Length', 0)) else {}
                    start(project, key, opts)
                else:
                    stop(project, key)
                return self.reply(200, view(project))
            if not post and not action:
                return self.reply(200, view(project))
            if not post and action in MODES:
                state = read(project)
                run = state['runs'].get(action, {})
                folder = directory(project, action, run)
                if key == 'recipe':
                    recipe = review.load_recipe(folder) if run else None
                    return self.reply(200, {'recipe': recipe})
                if key in EXTRA_FILES and run.get('files'):
                    if 'mosaic' in run['files']:
                        raise FileNotFoundError
                    output = folder / EXTRA_FILES[key]
                    if not output.exists():
                        raise FileNotFoundError
                elif key == 'bundle' and run.get('status') == 'complete':
                    output = None
                elif key in PRODUCTS and key in run.get('files', {}):
                    output = folder / PRODUCTS[key]
                else:
                    raise FileNotFoundError
            else:
                raise FileNotFoundError
        if output is None:
            return self.bundle(folder, run, state)
        return self.reply(
            200,
            path=output,
            download=key not in ('preview', 'dsmpreview', 'points', 'reference', 'alignment'),
        )

    def do_GET(self):
        try:
            self.route()
        except FileNotFoundError:
            self.reply(404, {'error': 'Survey or file unavailable.'})
        except (
            ValueError,
            KeyError,
            TypeError,
            OverflowError,
            RuntimeError,
            media.cv2.error,
            review.laspy.errors.LaspyException,
        ) as exc:
            self.reply(400, {'error': str(exc)})
        except (BrokenPipeError, ConnectionResetError):
            pass
        except OSError as exc:
            self.reply(500, {'error': f'Local storage error. {exc}'})

    do_POST = do_GET


if __name__ == '__main__':
    restore()
    print('Field Atlas at http://127.0.0.1:8732', flush=True)
    ThreadingHTTPServer((os.getenv('ATLAS_BIND', '127.0.0.1'), 8732), Handler).serve_forever()
