"""Repeatable tests with a tiny real GeoTIFF. No external data or network required."""

import io
import json
import socket
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import alignment, review, media, laspy, cv2, struct
import numpy as np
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
        self.assertFalse(engine.has_control([photo] * 6))
        path.write_bytes(b'invalid')
        with self.assertRaises(OSError):
            engine.inspect_photo(path)

    def test_missing_tags_and_spread(self):
        batch = [{'point': None, 'size': [1, 1]} for _ in range(5)]
        errors, warnings = engine.check_flight(batch)
        self.assertFalse(errors)
        self.assertIn('without GPS', warnings[0])
        self.assertTrue(engine.check_flight(batch[:4])[0])
        for i in range(3):
            batch[i]['point'] = [-85, 42 + i * 0.02]
        errors, warnings = engine.check_flight(batch)
        self.assertFalse(errors)
        self.assertEqual(len(warnings), 2)

    def test_xmp_gps_fallback(self):
        path = self.images / 'frame-000001.jpg'
        Image.new('RGB', (32, 24)).save(path)
        original = path.read_bytes()
        for tag in ('GpsLongitude', 'GpsLongtitude'):
            xml = (f'<x:xmpmeta drone-dji:{tag}="-85.671234567" '
                   'drone-dji:GpsLatitude="+42.913456789"></x:xmpmeta>').encode()
            path.write_bytes(original[:2] + b'\xff\xe1' + struct.pack('>H', len(xml) + 2) + xml + original[2:])
            photo = engine.inspect_photo(path)
            self.assertEqual(photo['point'], [-85.671234567, 42.913456789])
            self.assertEqual(photo['gpsSource'], 'DJI XMP')
        engine.prepare(self.project, 'ortho', photos=[dict(photo, file=path.name)])
        lines = (self.project / 'ortho/geo.txt').read_text().splitlines()
        self.assertEqual(lines, ['EPSG:4326', path.name + ' -85.671234567 42.913456789'])

    def test_unlocated_stitch_and_settings(self):
        payload = b'{"name":"Garden","height":32,"fov":84,"resolution":"2","autoBoundary":true}'
        status, state = self.request('/api', payload)
        self.assertEqual(status, 201)
        self.assertEqual((state['fov'], state['resolution'], state['autoBoundary']), (84, 2, True))
        state['photos'] = [dict(file=str(i), size=[32, 24], point=None) for i in range(5)]
        project = self.root / state['id']
        server.write(project, state)
        url = '/api/' + state['id']
        self.assertEqual(self.request(url + '/start/full', b'{}')[0], 400)
        self.assertEqual(self.request(url + '/start/ortho', b'{"resolution":-2}')[0], 400)
        with patch.object(server, 'ACTIVE', {}), patch.object(server.threading, 'Thread') as thread:
            status, result = self.request(url + '/start/ortho', b'{}')
            self.assertEqual(status, 200)
            self.assertFalse(result['positioned'])
            thread.return_value.start.assert_called_once()
        self.assertTrue(server.same_options({'options': {'resolution': '2'}},
                                           {'resolution': 2.0, 'autoBoundary': False}))

    def test_no_placeholder_coordinates(self):
        folder = self.project / 'ortho'
        path = folder / engine.PRODUCTS['ortho']
        path.parent.mkdir(parents=True)
        ds = gdal.GetDriverByName('GTiff').Create(str(path), 48, 32, 3, gdal.GDT_Byte)
        ds.SetGeoTransform((0, 0.1, 0, 0, 0, -0.1))
        sr = osr.SpatialReference()
        sr.ImportFromEPSG(32630)
        ds.SetProjection(sr.ExportToWkt())
        ds.GetRasterBand(1).Fill(140)
        ds = None
        result = engine.collect(folder)
        self.assertFalse(result['errors'])
        self.assertEqual(set(result['files']), {'preview', 'mosaic'})
        self.assertFalse(result['info']['georeferenced'])
        output = gdal.Open(str(folder / engine.PRODUCTS['mosaic']))
        self.assertIsNone(output.GetSpatialRef())
        self.assertIsNone(output.GetGeoTransform(can_return_null=True))
        self.assertEqual(output.GetRasterBand(1).ReadRaster(0, 0, 1, 1), bytes([140]))

    def test_worker_limit(self):
        with patch.dict('os.environ', {'ATLAS_WORKERS': '1'}):
            args = engine.prepare(self.project, 'full')
            self.assertEqual(args[args.index('--max-concurrency') + 1], '1')

    def test_independent_runs(self):
        path = self.images / 'frame.jpg'
        path.write_bytes(b'example')
        quick = engine.prepare(self.project, 'quick')
        ortho = engine.prepare(self.project, 'ortho')
        self.assertEqual(ortho[ortho.index('--orthophoto-resolution') + 1], '1')
        self.assertIn('--skip-3dmodel', ortho)
        self.assertNotIn('--fast-orthophoto', ortho)
        self.assertNotIn('--gltf', ortho)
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

    def test_reclip_saved_map(self):
        folder = self.project / 'ortho'
        path = folder / engine.PRODUCTS['ortho']
        path.parent.mkdir(parents=True)
        ds = gdal.GetDriverByName('GTiff').Create(str(path), 100, 100, 3, gdal.GDT_Byte)
        ds.SetGeoTransform((-86, 0.0001, 0, 43, 0, -0.0001))
        crs = osr.SpatialReference()
        crs.ImportFromEPSG(4326)
        ds.SetProjection(crs.ExportToWkt())
        ds = None
        original = path.read_bytes()
        ring = [[-85.998, 42.998], [-85.995, 42.998], [-85.995, 42.995], [-85.998, 42.998]]
        polygon = dict(type='Polygon', coordinates=[ring])
        run = dict(status='complete', started=7, files={'ortho': len(original)}, info={})
        server.write(self.project, dict(photos=[], boundary=polygon, runs={'ortho': run}))
        url = '/api/' + self.project.name + '/ortho/clip'
        self.assertEqual(self.request(url, b'{"started":6}')[0], 400)
        self.assertEqual(self.request(url, b'{"started":7}')[0], 200)
        clipped = folder / 'ortho-clipped.tif'
        self.assertLess(engine.raster_info(clipped)['width'], 100)
        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(server.read(self.project)['runs']['ortho']['boundary'], polygon)
        polygon['coordinates'] = [[[0, 0], [1, 0], [1, 1], [0, 0]]]
        with self.assertRaises(ValueError):
            engine.clip_to_boundary(folder, polygon)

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

    def test_video_with_timed_dji_gps(self):
        clip = self.root / 'trip.avi'
        writer = cv2.VideoWriter(str(clip), cv2.VideoWriter_fourcc(*'MJPG'), 10, (160, 120))
        self.assertTrue(writer.isOpened())
        for n in range(30):
            writer.write(np.full((120, 160, 3), n * 6, dtype='u1'))
        writer.release()
        subtitle = self.root / 'trip.srt'
        subtitle.write_text(
            ''.join(
                f'{i}\n00:00:0{i},000 --> 00:00:0{i + 1},000\n[latitude: 42.01] [longitude: -85.1{i}] [abs_alt: 165.4]\n\n'
                for i in range(3)
            )
        )
        state = {'photos': []}
        media.ingest(self.project, subtitle, 'Trip.SRT', 1, state, self.root)
        result = media.ingest(self.project, clip, 'trip.AVI', 1, state, self.root)
        self.assertEqual(result['added'], 3)
        self.assertAlmostEqual(state['photos'][2]['point'][0], -85.12)
        self.assertEqual(state['photos'][1]['seconds'], 1)
        self.assertIsNone(media.gps_at(([1], [(42, 18, 0)]), 5))
        self.assertIsNone(media.gps_at(([], []), 0))

    def test_selected_workspace(self):
        files = ['frame-000001.jpg', 'frame-000002.jpg']
        for name in files:
            (self.images / name).write_bytes(b'original')
        workspace = self.project / 'versions' / 'test'
        engine.prepare(self.project, 'full', {files[0]}, workspace)
        self.assertEqual([p.name for p in (workspace / 'full/images').iterdir()], [files[0]])
        state = {
            'photos': [{'file': name, 'point': None, 'size': [1, 1]} for name in files],
            'runs': {'full': {'status': 'complete', 'inputs': files}},
        }
        server.write(self.project, state)
        url = '/api/' + self.project.name + '/selection'
        status, updated = self.request(
            url, json.dumps(dict(files=[files[0]], excluded=True)).encode()
        )
        self.assertEqual(status, 200)
        self.assertTrue(updated['runs']['full']['stale'])
        self.assertEqual(len(server.included(updated)), 1)
        self.assertTrue((self.images / files[0]).exists())

    def test_mvsi_drops_ambiguous_points(self):
        header = struct.pack('<4sIIQQ', b'MVSI', 7, 0, 0, 2)
        for name in [b'frame-000005.jpg.tif', b'frame-000001.jpg.tif']:
            header += struct.pack('<Q', len(name)) + name + bytes(8 + 28 + 8)
        vertex = struct.pack('<fffQIfIf', 1, 2, 3, 2, 0, 0.5, 1, 0.3)

        def decode(n):
            buf = io.BytesIO(header + struct.pack('<Q', n) + vertex * n)
            return review.observations(buf, {(1000, 2000, 3000): 4}, [0.001] * 3, [0] * 3)

        self.assertEqual(decode(1), {4: ['frame-000005.jpg', 'frame-000001.jpg']})
        self.assertEqual(decode(2), {})

    def test_cloud_masks_and_alignment(self):
        folder = self.project / 'full'
        path = folder / engine.PRODUCTS['cloud']
        path.parent.mkdir(parents=True)
        las = laspy.create(point_format=3)
        las.x = np.array([500000.0, 500001.0, 500002.0, 500003.0])
        las.y = np.full(4, 4700000.0)
        las.z = np.arange(4, dtype=float)
        las.write(path)
        meta = review.build(folder)
        self.assertEqual(meta['linked'], 0)
        result = review.clean(
            folder,
            dict(
                threshold=256,
                low=1,
                high=2,
                strokes=[dict(i=2, r=0, keep=False), dict(i=3, r=0, keep=True)],
            ),
        )
        self.assertEqual(result['kept'], 2)
        np.testing.assert_allclose(laspy.read(folder / 'cleaned.laz').z, [1, 3])
        self.assertEqual(len(laspy.read(path).points), 4)
        (folder / 'alignment.json').write_text('{"fit":{"east":2,"north":-4}}')
        alignment.aligned(folder, dict(files={'cloud': 1}, info={'ortho': {'epsg': '32616'}}))
        shifted = laspy.read(folder / 'cloud.laz')
        np.testing.assert_allclose(np.array(shifted.x) - las.x, 2)
        np.testing.assert_allclose(np.array(shifted.y) - las.y, -4)
        with self.assertRaises(ValueError):
            review.clean(folder, dict(threshold=256, low=5, strokes=[]))

    def test_alignment_accept_and_reject(self):
        image = np.random.default_rng(32).integers(0, 256, (480, 480, 3), dtype='u1')
        reference = cv2.warpAffine(image, np.float32([[1, 0, 4], [0, 1, -6]]), (480, 480))
        fit = alignment.estimate(image, reference)
        np.testing.assert_allclose(fit['pixels'], [4, -6], atol=0.2)
        self.assertIsNone(alignment.estimate(image, np.zeros_like(image)))
        self.assertIsNone(alignment.estimate(image, np.rot90(image)))


if __name__ == '__main__':
    unittest.main()
