"""Single-user Field Atlas service. Publish only to loopback."""

import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import uuid
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from engine import PRODUCTS, check_flight, collect, inspect_photo, prepare

ROOT = Path(os.environ.get('ATLAS_DATA', '/data')).resolve()
STATIC = Path(__file__).resolve().parent / 'static'
LOCK = threading.RLock()
ACTIVE = {}
LIMIT = 80 * 1024 * 1024
MODES = ('quick', 'full')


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
    state['errors'], state['warnings'] = check_flight(state['photos'])
    for run_id, run in state['runs'].items():
        run['log'] = log_tail(project / run_id)
    state['free'] = shutil.disk_usage(ROOT).free
    state['busy'] = bool(ACTIVE)
    return state


def process(project, mode):
    folder = project / mode
    result = {'status': 'failed', 'mode': mode}
    try:
        command = prepare(project, mode)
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
            result['errors'] = [f'OpenDroneMap exited with code {code}. Check the processing log.']
        else:
            result.update(collect(folder))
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
                    inputCount=len(state['photos']),
                )
                write(project, state)
            finally:
                ACTIVE.clear()


def start(project, mode):
    state = read(project)
    errors, _ = check_flight(state['photos'])
    if errors:
        raise ValueError(' '.join(errors))
    if ACTIVE:
        raise ValueError('Another reconstruction is running.')
    if state['runs'].get(mode, {}).get('status') == 'complete':
        raise ValueError('This output is already available.')
    state['runs'][mode] = {'status': 'running', 'started': time.time()}
    write(project, state)
    ACTIVE.update(project=project, mode=mode, cancel=False)
    threading.Thread(target=process, args=(project, mode), daemon=True).start()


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
            "default-src 'self'; script-src 'self'; img-src 'self' blob: data:; "
            "style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; object-src 'none'",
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
        if not 0 < length <= LIMIT:
            raise ValueError('Choose JPEGs under 80 MiB each.')
        with LOCK:
            if read(project)['runs']:
                raise ValueError('Start a new survey to change the photos.')
        temp = project / (uuid.uuid4().hex + '.part')
        try:
            with temp.open('wb') as stream:
                while length:
                    chunk = self.rfile.read(min(1024 * 1024, length))
                    if not chunk:
                        raise ValueError('Upload interrupted.')
                    stream.write(chunk)
                    length -= len(chunk)
            try:
                photo = inspect_photo(temp)
            except Exception as exc:
                raise ValueError('Unreadable JPEG or metadata. Check the original file.') from exc
            with LOCK:
                state = read(project)
                if state['runs']:
                    raise ValueError('Survey is locked.')
                if any(p['digest'] == photo['digest'] for p in state['photos']):
                    return self.reply(200, {'duplicate': True})
                photo['file'] = f'frame-{len(state["photos"]) + 1:06}.jpg'
                temp.replace(project / 'images' / photo['file'])
                state['photos'].append(photo)
                write(project, state)
            self.reply(201, photo)
        finally:
            temp.unlink(missing_ok=True)

    def bundle(self, folder, run):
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
                archive.write(path, path.name)
            archive.writestr('survey.json', json.dumps(run, indent=2))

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
        if not post and path in ('/', '/app.js', '/style.css', '/deck.min.js'):
            return self.reply(200, path=STATIC / (path[1:] or 'index.html'))
        if path == '/api':
            if not post:
                with LOCK:
                    projects = []
                    for file in ROOT.glob('*/state.json'):
                        state = read(file.parent)
                        projects.append({key: state[key] for key in ('id', 'name', 'created')})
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
            (project / 'images').mkdir(parents=True)
            state = {
                'id': project.name,
                'name': name,
                'created': time.time(),
                'height': height,
                'photos': [],
                'runs': {},
            }
            write(project, state)
            return self.reply(201, state)
        match = re.fullmatch(r'/api/([a-f0-9]{32})(?:/([a-z]+)(?:/([a-z]+))?)?', path)
        if not match:
            raise FileNotFoundError
        survey, action, key = match.groups()
        project = ROOT / survey
        if post and action == 'photo' and not key:
            return self.upload(project, int(self.headers.get('Content-Length', 0)))
        with LOCK:
            if post and action in ('start', 'stop') and key in MODES:
                (start if action == 'start' else stop)(project, key)
                return self.reply(200, view(project))
            if not post and not action:
                return self.reply(200, view(project))
            if not post and action in MODES:
                run = read(project)['runs'].get(action, {})
                if key == 'bundle' and run.get('status') == 'complete':
                    output = None
                elif key in PRODUCTS and key in run.get('files', {}):
                    output = project / action / PRODUCTS[key]
                else:
                    raise FileNotFoundError
            else:
                raise FileNotFoundError
        if output is None:
            return self.bundle(project / action, run)
        return self.reply(200, path=output, download=key != 'preview')

    def do_GET(self):
        try:
            self.route()
        except FileNotFoundError:
            self.reply(404, {'error': 'Survey or file unavailable.'})
        except (ValueError, KeyError, TypeError) as exc:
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
