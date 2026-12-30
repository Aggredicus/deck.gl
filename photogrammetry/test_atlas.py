"""Repeatable tests with a tiny real GeoTIFF. No external data or network required."""

import io
import json
import socket
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import engine
import server
from osgeo import gdal, osr
from PIL import Image, TiffImagePlugin


class AtlasTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.project = self.root / ('a' * 32)
        self.images = self.project / 'images'
        self.images.mkdir(parents=True)

    def request(
        self, path, body=None, host='127.0.0.1:8732', origin='http://127.0.0.1:8732', header=True
    ):
        method = 'GET' if body is None else 'POST'
        headers = [f'{method} {path} HTTP/1.0', 'Host: ' + host, 'Origin: ' + origin]
        if header:
            headers.append('X-Atlas: local')
        headers.append(f'Content-Length: {len(body or b"")}')
        left, right = socket.socketpair()
        with (
            left,
            right,
            patch.object(server, 'ROOT', self.root),
            patch.object(server.Handler, 'log_request'),
        ):
            left.sendall(('\r\n'.join(headers) + '\r\n\r\n').encode() + (body or b''))
            left.shutdown(socket.SHUT_WR)
            server.Handler(right, ('127.0.0.1', 8000), None)
            right.shutdown(socket.SHUT_WR)
            raw = left.recv(65536)
            head, payload = raw.split(b'\r\n\r\n', 1)
            return int(head.split()[1]), json.loads(payload)

    def test_request_boundaries(self):
        self.assertEqual(self.request('/api', host='outside.test')[0], 403)
        self.assertEqual(self.request('/api', origin='https://outside.test')[0], 403)
        self.assertEqual(self.request('/api', b'{}', header=False)[0], 403)
        self.assertEqual(self.request('/api/../server.py')[0], 404)
        self.assertEqual(self.request('/api', b'{"name":"blank","height":-1}')[0], 400)

    def test_import_and_rejection(self):
        status, survey = self.request('/api', b'{"name":"orchard","height":32}')
        self.assertEqual(status, 201)
        url = '/api/' + survey['id']
        jpeg = io.BytesIO()
        Image.new('RGB', (32, 24)).save(jpeg, format='JPEG')
        self.assertEqual(self.request(url + '/photo', b'bad file')[0], 400)
        self.assertEqual(self.request(url + '/photo', jpeg.getvalue())[0], 201)
        self.assertTrue(self.request(url + '/photo', jpeg.getvalue())[1]['duplicate'])
        self.assertEqual(len(self.request(url)[1]['photos']), 1)
        self.assertEqual(self.request(url + '/start/full', b'')[0], 400)
        self.assertEqual(self.request(url + '/full/model')[0], 404)
        self.assertEqual(self.request(url + '/quick/bundle')[0], 404)

    def test_original_gps_and_duplicate(self):
        rational = TiffImagePlugin.IFDRational
        exif = Image.Exif()
        exif[34853] = {
            1: 'N',
            2: tuple(map(rational, (43, 30, 0))),
            3: 'W',
            4: tuple(map(rational, (85, 15, 0))),
        }
        path = self.images / 'frame.jpg'
        Image.new('RGB', (32, 24)).save(path, exif=exif)
        photo = engine.inspect_photo(path)
        self.assertEqual(photo['point'], [-85.25, 43.5])
        self.assertEqual(photo['size'], [32, 24])
        self.assertEqual(photo, engine.inspect_photo(path))
        self.assertTrue(engine.check_flight([photo] * 6)[0])
        path.write_bytes(b'invalid')
        with self.assertRaises(OSError):
            engine.inspect_photo(path)

    def test_missing_tags_and_spread(self):
        batch = [{'point': None, 'size': [1, 1]} for _ in range(5)]
        self.assertTrue(engine.check_flight(batch)[0])
        for i in range(3):
            batch[i]['point'] = [-85, 42 + i * 0.02]
        errors, warnings = engine.check_flight(batch)
        self.assertFalse(errors)
        self.assertEqual(len(warnings), 2)

    def test_worker_limit(self):
        with patch.dict('os.environ', {'ATLAS_WORKERS': '1'}):
            args = engine.prepare(self.project, 'full')
            self.assertEqual(args[args.index('--max-concurrency') + 1], '1')

    def test_independent_runs(self):
        path = self.images / 'frame.jpg'
        path.write_bytes(b'example')
        quick = engine.prepare(self.project, 'quick')
        full = engine.prepare(self.project, 'full')
        self.assertIn('--fast-orthophoto', quick)
        self.assertNotIn('--fast-orthophoto', full)
        self.assertIn('--gltf', full)
        self.assertIn('--dsm', full)
        self.assertEqual((self.project / 'full/images/frame.jpg').read_bytes(), path.read_bytes())

    def test_raster_preview_and_archive(self):
        folder = self.project / 'quick'
        path = folder / engine.PRODUCTS['ortho']
        path.parent.mkdir(parents=True)
        ds = gdal.GetDriverByName('GTiff').Create(str(path), 48, 32, 3, gdal.GDT_Byte)
        ds.SetGeoTransform((500000, 0.04, 0, 4700000, 0, -0.04))
        sr = osr.SpatialReference()
        sr.ImportFromEPSG(32616)
        ds.SetProjection(sr.ExportToWkt())
        ds.GetRasterBand(1).Fill(140)
        ds = None
        result = engine.collect(folder)
        self.assertEqual(result['errors'], [])
        west, south, east, north = result['info']['bounds']
        self.assertAlmostEqual(west, -87, places=4)
        self.assertLess(west, east)
        self.assertLess(south, north)
        self.assertEqual(result['info']['ortho']['width'], 48)
        handler = object.__new__(server.Handler)
        handler.wfile = io.BytesIO()
        handler.request_version = 'HTTP/1.0'
        handler.command = 'GET'
        handler.log_request = lambda *_: None
        handler.bundle(folder, result)
        with zipfile.ZipFile(handler.wfile) as archive:
            self.assertEqual(archive.read(path.name), path.read_bytes())
            self.assertEqual(json.loads(archive.read('survey.json')), result)

    def test_reject_incomplete_and_corrupt(self):
        folder = self.project / 'full'
        for key in ('ortho', 'model', 'cloud'):
            path = folder / engine.PRODUCTS[key]
            path.parent.mkdir(parents=True)
            path.write_bytes(b'bad')
        result = engine.collect(folder)
        self.assertEqual(len(result['errors']), 4)
        self.assertFalse(result['files'])

    def test_recover_interrupted(self):
        server.write(self.project, {'runs': {'quick': {'status': 'running'}}})
        with patch.object(server, 'ROOT', self.root):
            server.restore()
        self.assertEqual(server.read(self.project)['runs']['quick']['status'], 'interrupted')


if __name__ == '__main__':
    unittest.main()
