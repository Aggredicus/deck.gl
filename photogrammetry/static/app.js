import {editor} from './editor.js';
import {prescanJpegs} from './exif.js';

/** Local survey controls, flight diagnostics, map tools and gallery state. */
const el = id => document.getElementById(id);
const modes = [...document.querySelectorAll('input[name=mode]')];
const modeNames = {ortho: 'Orthophoto', quick: 'Quick preview', full: 'Full survey'};
const products = {
  mosaic: 'Stitched image · TIFF (no GPS)',
  ortho: 'Orthophoto · GeoTIFF',
  cloud: 'Point cloud · LAZ',
  model: 'Textured 3D · GLB',
  surface: 'Surface · GeoTIFF',
  report: 'Quality report · PDF',
  preview: 'Screen preview · PNG',
  pgw: 'World file · PGW',
  registration: 'Terrain registration · JSON',
  dsmpreview: 'Surface preview · PNG'
};
const extraLabels = {
  cleaned: 'Cleaned point cloud · LAZ',
  orthoclipped: 'Clipped orthophoto · GeoTIFF',
  surfaceclipped: 'Clipped surface · GeoTIFF',
  alignedmap: 'Aligned map · GeoTIFF',
  alignedcloud: 'Aligned cloud · LAZ',
  alignedsurface: 'Aligned surface · GeoTIFF',
  placement: 'Model offset · JSON'
};

let survey,
  timer,
  viewer,
  mapKey,
  uploading = false,
  page = 0,
  selectionVersion = 0,
  cancel = false,
  activeEditor,
  reviewKey,
  reference,
  compareVersion = 0,
  viewTicket = 0,
  surfaceMode = false,
  measuring = false,
  measurePts = [],
  lastViewState = null,
  lastStatus = {},
  lightboxList = [],
  lightboxIndex = -1,
  dragDepth = 0;

const relativePaths = new WeakMap();
const selected = () => modes.find(item => item.checked).value;
const endpoint = () => `/api/${survey.id}`;
const points = () => survey?.photos.filter(photo => photo.point && !photo.excluded) || [];
const mb = size => `${(size / 1048576).toFixed(1)} MiB`;

/** Read a local survey or submit one bounded request. */
async function request(url, body, headers = {}) {
  const response = await fetch(
    url,
    body === undefined ? {} : {method: 'POST', headers: {'X-Atlas': 'local', ...headers}, body}
  );
  const result = await response.json();
  if (!response.ok) throw Error(result.error);
  return result;
}

/** Present errors as plain text, including filenames from removable media. */
function message(text = '') {
  el('error').textContent = text;
  el('error').hidden = !text;
}

/** Update the three figures below the active map. */
function stats(items) {
  el('stats').replaceChildren(
    ...items.map(([value, label]) => {
      const cell = document.createElement('div');
      const number = document.createElement('b');
      number.textContent = value;
      const caption = document.createElement('small');
      caption.textContent = label;
      cell.append(number, caption);
      return cell;
    })
  );
}

/** Haversine distance in metres between two [lon, lat] points. */
function haversineM([lon1, lat1], [lon2, lat2]) {
  const r = 6371000;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.sqrt(a));
}

/** Polygon area in m² for [lon, lat] coordinates via local equirectangular projection. */
function polygonAreaM2(pts) {
  if (pts.length < 3) return 0;
  const lat0 = (pts.reduce((s, p) => s + p[1], 0) / pts.length) * (Math.PI / 180);
  const kx = 111320 * Math.cos(lat0);
  const ky = 110540;
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a[0] * kx * b[1] * ky - b[0] * kx * a[1] * ky;
  }
  return Math.abs(sum) / 2;
}

/** Estimate ground footprint polygon ([lon, lat]) around a camera center. */
function footprintFor(photo, heightM, fovDeg) {
  if (!photo.point) return null;
  const [w, h] = photo.size || [4000, 3000];
  const diag = Math.hypot(w, h);
  const hM = photo.relAlt && photo.relAlt > 1 ? photo.relAlt : heightM;
  const groundDiag = 2 * hM * Math.tan((fovDeg * Math.PI) / 360);
  const gw = groundDiag * (w / diag);
  const gh = groundDiag * (h / diag);
  const rad = ((photo.yaw || 0) * Math.PI) / 180;
  const cosY = Math.cos(rad);
  const sinY = Math.sin(rad);
  const [lon, lat] = photo.point;
  const mx = 111320 * Math.cos((lat * Math.PI) / 180);
  const my = 110540;
  const corners = [
    [-gw / 2, -gh / 2],
    [gw / 2, -gh / 2],
    [gw / 2, gh / 2],
    [-gw / 2, gh / 2]
  ];
  return corners.map(([dx, dy]) => [
    lon + (dx * cosY - dy * sinY) / mx,
    lat + (dx * sinY + dy * cosY) / my
  ]);
}

/** Return the active sort order for gallery and flight path. */
function photoOrder(list) {
  return [...list].sort((a, b) => {
    if (a.captured && b.captured) return a.captured.localeCompare(b.captured);
    if (a.seconds != null && b.seconds != null && a.name === b.name) return a.seconds - b.seconds;
    return (a.file || '').localeCompare(b.file || '');
  });
}

/** Persist calculator preferences locally so the next flight starts where you left off. */
function cameraPreset() {
  return [...el('preset').options].find(o => Number(o.value) === Number(el('angle').value));
}

function loadCalcPrefs() {
  try {
    const saved = JSON.parse(localStorage.getItem('atlas-calc') || 'null');
    if (!saved) return;
    for (const id of ['front', 'side', 'angle', 'height']) {
      if (saved[id] != null) el(id).value = saved[id];
    }
    if (saved.height != null) el('flightHeight').value = saved.height;
    const match = cameraPreset();
    el('preset').value = match ? match.value : 'custom';
  } catch {}
}

function saveCalcPrefs() {
  try {
    localStorage.setItem(
      'atlas-calc',
      JSON.stringify({
        height: el('height').value,
        front: el('front').value,
        side: el('side').value,
        angle: el('angle').value
      })
    );
  } catch {}
}

/** Estimate a nadir footprint, GSD and max flight speed from FOV and 4:3 aspect. */
function plan() {
  const fields = ['height', 'front', 'side', 'angle'].map(el);
  if (fields.some(field => !field.value || !field.validity.valid)) {
    el('estimate').textContent = 'Check the height, overlap and field of view.';
    if (!el('diagram').hasAttribute('hidden')) el('stats').replaceChildren();
    return;
  }
  const [height, front, side, angle] = fields.map(field => Number(field.value));
  const diagonal = 2 * height * Math.tan((angle * Math.PI) / 360);
  const width = diagonal * 0.8;
  const length = diagonal * 0.6;
  const step = length * (1 - front / 100);
  const lane = width * (1 - side / 100);
  const gsd = (diagonal / 5000) * 100;
  el('estimate').textContent =
    `Photo every ${step.toFixed(1)} m · Passes ${lane.toFixed(1)} m apart · ~${gsd.toFixed(2)} cm/px (12 MP). Max speed: ${(Math.floor(step * 5) / 10).toFixed(1)} m/s @ 2 s, ${(Math.floor((step / 3) * 10) / 10).toFixed(1)} m/s @ 3 s.`;
  saveCalcPrefs();
  if (el('diagram').hasAttribute('hidden')) return;
  stats([
    [`${step.toFixed(1)} m`, 'Photo spacing'],
    [`${lane.toFixed(1)} m`, 'Pass spacing'],
    [`${width.toFixed(0)} × ${length.toFixed(0)} m`, 'Frame footprint']
  ]);
  const scale = Math.min(515 / (width + lane * 4), 270 / (length + step * 6));
  const w = width * scale,
    h = length * scale;
  const lines = [],
    circles = [],
    frames = [];
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 7; j++) {
      const x = 325 + (i - 2) * lane * scale,
        y = 166 + (i % 2 ? j - 3 : 3 - j) * step * scale;
      lines.push(`${x},${y}`);
      circles.push(
        `<circle cx="${x}" cy="${y}" r="3.6" fill="#d9fca2" stroke="#123b32" stroke-width="1.2"/>`
      );
      if ((i === 2 && j === 3) || (i === 2 && j === 4) || (i === 3 && j === 3)) {
        frames.push(
          `<rect x="${x - w / 2}" y="${y - h / 2}" width="${w}" height="${h}" fill="#c5f5bc" fill-opacity=".07" stroke="#94cbb4" stroke-dasharray="5 4"/>`
        );
      }
    }
  }
  el('diagram').innerHTML =
    `<rect x="${325 - 2 * lane * scale - w / 2}" y="${166 - 3 * step * scale - h / 2}" width="${4 * lane * scale + w}" height="${6 * step * scale + h}" fill="#73bf98" fill-opacity=".09" stroke="#72a995" rx="3"/>${frames.join('')}<polyline points="${lines.join(' ')}" stroke="#c6ed92" stroke-width="1.6" fill="none"/>${circles.join('')}<circle cx="${325 - 2 * lane * scale}" cy="${166 + 3 * step * scale}" r="8" fill="none" stroke="#fff"/>`;
}

/** Update the metric/imperial scale bar from the current Deck view state. */
function updateScaleBar(vs) {
  if (!vs || !el('map') || el('map').hidden) {
    el('scaleBar').hidden = true;
    return;
  }
  const mpp = (156543.03392 * Math.cos((vs.latitude * Math.PI) / 180)) / 2 ** vs.zoom;
  const targetM = mpp * 100;
  const steps = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000];
  const chosen = steps.find(s => s >= targetM * 0.6) || steps.at(-1);
  const px = Math.max(24, Math.min(180, chosen / mpp));
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
  el('scaleBar').hidden = false;
  el('scaleBar').innerHTML = `${label}<span style="width:${Math.round(px)}px"></span>`;
}

function updateMeasureBar() {
  if (!measuring) {
    el('measureBar').hidden = true;
    return;
  }
  el('measureBar').hidden = false;
  let dist = 0;
  for (let i = 1; i < measurePts.length; i++) dist += haversineM(measurePts[i - 1], measurePts[i]);
  const area = measurePts.length >= 3 ? polygonAreaM2(measurePts) : 0;
  const text =
    measurePts.length === 0
      ? 'Click map to measure distance or area'
      : measurePts.length === 1
        ? 'Click another point'
        : `${dist.toFixed(1)} m (${(dist * 3.28084).toFixed(0)} ft)` +
          (area ? ` · ${area.toFixed(0)} m² (${(area / 4046.856).toFixed(3)} ac)` : '');
  const span = document.createElement('span');
  span.textContent = text;
  const clear = document.createElement('button');
  clear.textContent = 'Clear';
  clear.onclick = () => {
    measurePts = [];
    updateMeasureBar();
    draw(false);
  };
  el('measureBar').replaceChildren(span, clear);
}

/** Build a deck.gl layer stack for the flat map view. */
function buildMapLayers(image, dsmImage, bounds, allPhotos) {
  const deck = window.deck;
  const diag = survey?.diagnostics || {};
  const outlierSet = new Set([
    ...(diag.altitudeOutlierFiles || []),
    ...(diag.nonNadirFiles || []),
    ...(diag.blurryFiles || [])
  ]);
  const activePhotos = allPhotos.filter(p => p.point);
  const includedPhotos = photoOrder(activePhotos.filter(p => !p.excluded));
  const fovDeg = Number(el('angle').value) || 82.1;
  const hM = survey?.height || Number(el('flightHeight').value) || 32;
  const fpData = el('footprintsToggle').checked
    ? includedPhotos.map(p => ({photo: p, polygon: footprintFor(p, hM, fovDeg)})).filter(d => d.polygon)
    : [];
  const layers = [];

  if (el('basemapToggle').checked) {
    layers.push(
      new deck.TileLayer({
        id: 'basemap',
        data: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        minZoom: 0,
        maxZoom: 19,
        tileSize: 256,
        renderSubLayers: props => {
          const [[west, south], [east, north]] = props.tile.boundingBox;
          return new deck.BitmapLayer(props, {
            data: null,
            image: props.data,
            bounds: [west, south, east, north]
          });
        }
      })
    );
  }
  if (reference && bounds) {
    layers.push(
      new deck.BitmapLayer({
        id: 'aerial',
        image: `${endpoint()}/${selected()}/reference?${compareVersion}`,
        bounds,
        _imageCoordinateSystem: 'cartesian'
      })
    );
  }
  if (surfaceMode && dsmImage && bounds) {
    layers.push(
      new deck.BitmapLayer({
        id: 'dsm',
        image: dsmImage,
        bounds,
        _imageCoordinateSystem: 'cartesian'
      })
    );
  } else if (image && bounds) {
    layers.push(
      new deck.BitmapLayer({
        id: 'orthophoto',
        image,
        opacity: reference ? el('blend').value / 100 : 1,
        bounds: reference?.fit && el('correct').checked ? reference.adjusted : bounds,
        _imageCoordinateSystem: 'cartesian'
      })
    );
  }
  if (survey?.boundary?.coordinates?.[0]) {
    layers.push(
      new deck.PolygonLayer({
        id: 'boundary',
        data: [survey.boundary.coordinates[0]],
        getPolygon: d => d,
        filled: false,
        stroked: true,
        getLineColor: [255, 224, 102, 230],
        getLineWidth: 2,
        lineWidthUnits: 'pixels'
      })
    );
  }
  if (fpData.length) {
    layers.push(
      new deck.PolygonLayer({
        id: 'footprints',
        data: fpData,
        getPolygon: d => d.polygon,
        getFillColor: [185, 245, 175, 24],
        getLineColor: [165, 225, 180, 120],
        stroked: true,
        getLineWidth: 1,
        lineWidthUnits: 'pixels'
      })
    );
  }
  if (el('pathToggle').checked && includedPhotos.length >= 2) {
    layers.push(
      new deck.PathLayer({
        id: 'flight-path',
        data: [{path: includedPhotos.map(p => p.point)}],
        getPath: d => d.path,
        getColor: [220, 245, 153, 190],
        getWidth: 2,
        widthUnits: 'pixels'
      })
    );
  }
  if (el('markers').checked && activePhotos.length) {
    layers.push(
      new deck.ScatterplotLayer({
        id: 'captures',
        data: activePhotos,
        getPosition: p => p.point,
        getRadius: p => (p.excluded ? 4 : outlierSet.has(p.file) ? 6.5 : 5.5),
        radiusUnits: 'pixels',
        getFillColor: p =>
          p.excluded
            ? [196, 110, 100, 170]
            : outlierSet.has(p.file)
              ? [245, 176, 65, 255]
              : [219, 249, 135, 255],
        stroked: true,
        getLineColor: [12, 47, 37],
        getLineWidth: 1.5,
        lineWidthUnits: 'pixels',
        pickable: true
      })
    );
  }
  if (measurePts.length) {
    if (measurePts.length >= 3) {
      layers.push(
        new deck.PolygonLayer({
          id: 'measure-poly',
          data: [measurePts],
          getPolygon: d => d,
          getFillColor: [255, 246, 76, 40],
          getLineColor: [255, 246, 76, 220],
          getLineWidth: 2,
          lineWidthUnits: 'pixels'
        })
      );
    } else if (measurePts.length === 2) {
      layers.push(
        new deck.PathLayer({
          id: 'measure-line',
          data: [{path: measurePts}],
          getPath: d => d.path,
          getColor: [255, 246, 76, 240],
          getWidth: 2.5,
          widthUnits: 'pixels'
        })
      );
    }
    layers.push(
      new deck.ScatterplotLayer({
        id: 'measure-pts',
        data: measurePts,
        getPosition: d => d,
        getRadius: 5,
        radiusUnits: 'pixels',
        getFillColor: [255, 246, 76],
        stroked: true,
        getLineColor: [12, 47, 37],
        getLineWidth: 1.5,
        lineWidthUnits: 'pixels'
      })
    );
  }
  return layers;
}

/** Fit EXIF positions or display the north-up Web Mercator preview. */
function draw(fit = false) {
  const allPhotos = survey?.photos || [];
  const data = points();
  const run = survey?.runs[selected()];
  const bounds = run?.info?.bounds;
  el('osmCredit').hidden = true;
  el('qualityBar').hidden = true;
  const sheet = el('contactSheet');
  sheet.hidden = true;
  if (allPhotos.length && !bounds && !data.length && !run?.files?.mosaic) {
    viewer?.finalize();
    viewer = mapKey = lastViewState = null;
    for (const id of ['map', 'diagram', 'tools', 'scaleBar', 'sample', 'measureBar', 'fallback']) {
      el(id).hidden = true;
    }
    el('mapTitle').textContent = 'Photo preview';
    el('legend').textContent = 'Photos before stitching · no map position';
    if (sheet.dataset.key !== `${survey.id}/${allPhotos.length}/${selectionVersion}`) {
      sheet.dataset.key = `${survey.id}/${allPhotos.length}/${selectionVersion}`;
      sheet.replaceChildren(...allPhotos.filter(p => !p.excluded).slice(0, 6).map(p => {
        const img = document.createElement('img');
        img.src = `${endpoint()}/thumb/${p.file}`;
        img.alt = p.name || p.file;
        return img;
      }));
    }
    sheet.hidden = false;
    stats([[allPhotos.length, 'Imported'], [allPhotos.filter(p => !p.excluded).length, 'Selected'], ['Local', 'Image space']]);
    return;
  }
  if (run?.files?.mosaic) {
    viewer?.finalize();
    viewer = mapKey = lastViewState = null;
    for (const id of ['map', 'diagram', 'tools', 'scaleBar', 'sample', 'measureBar']) el(id).hidden = true;
    el('mapTitle').textContent = 'Stitched image';
    el('legend').textContent = 'Local image · location and scale unknown';
    const preview = el('fallback');
    preview.hidden = !run.files.preview;
    if (run.files.preview) preview.src = `${endpoint()}/${selected()}/preview`;
    const {width, height} = run.info.mosaic;
    stats([[`${width} × ${height}`, 'Image pixels'], [run.info.alignment?.used ?? '—', 'Aligned'], ['Unknown', 'Map scale']]);
    return;
  }
  const image = bounds ? `${endpoint()}/${selected()}/preview` : null;
  const dsmImage = bounds && run?.extras?.dsmpreview ? `${endpoint()}/${selected()}/dsmpreview` : null;
  const key = [
    survey?.id,
    selected(),
    data.length,
    run?.ended,
    selectionVersion,
    reference?.provider,
    surfaceMode
  ].join('/');
  const show = Boolean(data.length || image || survey?.boundary);
  el('diagram').toggleAttribute('hidden', show);
  el('map').hidden = !show;
  el('tools').hidden = !show;
  el('sample').hidden = show;
  el('mapTitle').textContent = surfaceMode && dsmImage
    ? 'Surface height (DSM)'
    : image
      ? 'Orthophoto'
      : show
        ? 'Photo positions'
        : 'Capture grid';
  if (!show) {
    viewer?.finalize();
    viewer = null;
    mapKey = null;
    el('fallback').hidden = true;
    el('scaleBar').hidden = true;
    el('legend').textContent = 'Illustration only · Flat ground';
    return;
  }
  const raster = run?.info?.ortho;
  const dsmRange = run?.info?.dsmRange;
  stats(
    raster
      ? [
          [`${raster.width} × ${raster.height}`, 'Raster pixels'],
          [
            raster.units === 'metre'
              ? `${(raster.pixelSize * 100).toFixed(2)} cm`
              : raster.pixelSize.toPrecision(3),
            'Pixel size'
          ],
          [
            run.info.points?.toLocaleString() || data.length,
            run.info.points ? 'Cloud points' : 'GPS photos'
          ]
        ]
      : [
          [allPhotos.length, 'Photos'],
          [data.length, 'GPS tags'],
          [`${survey.height} m`, 'Planned AGL']
        ]
  );
  // Quality strip from stats.json
  const qStats = run?.info?.stats;
  const alignment = run?.info?.alignment;
  if (raster && (qStats || alignment)) {
    const bits = [];
    if (alignment) bits.push(`<b>${alignment.used}/${run.inputCount || alignment.input}</b> aligned`);
    if (qStats?.gsdCm) bits.push(`<b>${qStats.gsdCm} cm/px</b> avg GSD`);
    if (qStats?.areaM2) bits.push(`<b>${qStats.areaM2.toLocaleString()} m²</b> (${(qStats.areaM2 / 4046.856).toFixed(2)} ac)`);
    if (qStats?.reprojectionPx != null) bits.push(`<b>${qStats.reprojectionPx} px</b> reprojection`);
    el('qualityBar').hidden = !bits.length;
    el('qualityBar').innerHTML = bits.join(' · ');
  } else {
    el('qualityBar').hidden = true;
  }

  el('osmCredit').hidden = !el('basemapToggle').checked;
  const refreshLayers = () => {
    el('osmCredit').hidden = !el('basemapToggle').checked;
    if (viewer) viewer.setProps({layers: buildMapLayers(image, dsmImage, bounds, allPhotos)});
  };
  el('markers').onchange =
    el('pathToggle').onchange =
    el('footprintsToggle').onchange =
    el('basemapToggle').onchange =
    el('blend').oninput =
    el('correct').onchange =
      refreshLayers;

  if (key === mapKey && !fit) {
    refreshLayers();
    return;
  }
  const refit = fit || !viewer || Boolean(image && key !== mapKey) || key.split('/')[0] !== mapKey?.split('/')[0] || !lastViewState;
  mapKey = key;
  if (refit && !image) el('markers').checked = true;
  el('legend').textContent = surfaceMode && dsmRange
    ? `DSM · ${dsmRange.minZ} to ${dsmRange.maxZ} m`
    : image
      ? `Source · ${raster.crs}`
      : 'GPS centers · Amber = check flag · Coral = excluded';
  el('fallback').hidden = true;
  const fallback = () => {
    if (key !== mapKey) return;
    el('map').hidden = true;
    el('tools').hidden = true;
    el('scaleBar').hidden = true;
    el('legend').textContent = image
      ? 'Image preview · WebGL unavailable'
      : 'WebGL unavailable · GPS counts below';
    if (image) {
      el('fallback').src = surfaceMode && dsmImage ? dsmImage : image;
      el('fallback').hidden = false;
    }
  };
  try {
    const deck = window.deck;
    const coordPts = [
      ...data.map(p => p.point),
      ...(survey?.boundary?.coordinates?.[0] || [])
    ];
    const xs = coordPts.map(p => p[0]),
      ys = coordPts.map(p => p[1]);
    const [west, south, east, north] = bounds || [
      xs.reduce((a, b) => Math.min(a, b), Infinity),
      ys.reduce((a, b) => Math.min(a, b), Infinity),
      xs.reduce((a, b) => Math.max(a, b), -Infinity),
      ys.reduce((a, b) => Math.max(a, b), -Infinity)
    ];
    const viewport = new deck.WebMercatorViewport({
      width: el('panel').clientWidth || 640,
      height: el('panel').clientHeight || 360
    });
    const fitted = viewport.fitBounds(
      [
        [west, south],
        [east, north]
      ],
      {padding: 34, maxZoom: 21, minExtent: 0.00001}
    );
    const viewState = refit ? {...fitted, maxZoom: 23} : lastViewState;
    lastViewState = viewState;
    const props = {
      initialViewState: refit ? viewState : undefined,
      layers: buildMapLayers(image, dsmImage, bounds, allPhotos),
      onError: fallback,
      onViewStateChange: ({viewState: vs}) => {
        lastViewState = vs;
        updateScaleBar(vs);
      },
      onClick: info => {
        if (measuring && info.coordinate) {
          measurePts.push(info.coordinate.slice(0, 2));
          updateMeasureBar();
          refreshLayers();
          return;
        }
        if (info.object?.file) openLightboxByFile(info.object.file);
      }
    };
    if (!viewer) {
      viewer = new deck.Deck({
        parent: el('map'),
        controller: true,
        getTooltip: ({object}) => object?.file && labelFor(object),
        ...props
      });
    } else viewer.setProps(props);
    updateScaleBar(lastViewState);
  } catch {
    fallback();
  }
}

/** Render the flight diagnostics card with one-click exclusion helpers. */
function renderDiagnostics() {
  const box = el('diagnostics');
  const d = survey?.diagnostics;
  if (!survey || !d || !d.count) {
    box.hidden = true;
    return;
  }
  box.replaceChildren();
  const addRow = (text, warn = false, files = null, actionLabel = '') => {
    const row = document.createElement('div');
    row.className = 'diag-row' + (warn ? ' warn' : '');
    const b = document.createElement('b');
    b.textContent = text;
    row.append(b);
    if (files?.length && !survey.busy && !uploading) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = `${actionLabel} (${files.length})`;
      btn.onclick = () => choose(files, true);
      row.append(btn);
    }
    box.append(row);
  };
  if (d.altitudeMedian != null) {
    const src = d.altitudeSource === 'relative' ? 'AGL' : 'abs';
    const spread = d.altitudeSpread != null ? ` (range ${d.altitudeMin}–${d.altitudeMax} m)` : '';
    const out = d.altitudeOutlierFiles;
    addRow(
      `Height ${d.altitudeMedian} m ${src}${spread}`,
      Boolean(out.length),
      out,
      'Exclude outliers'
    );
  }
  if (d.pitchMedian != null) {
    const nadir = d.pitchMedian <= -75;
    addRow(
      `Gimbal pitch ${d.pitchMedian}° ${nadir ? '(straight down)' : '(tilted)'}`,
      Boolean(d.nonNadirFiles.length),
      d.nonNadirFiles,
      'Exclude tilted'
    );
  }
  if (d.blurryFiles?.length) {
    addRow(`${d.blurryFiles.length} soft/blurry photos detected`, true, d.blurryFiles, 'Exclude blurry');
  }
  if (d.missingGpsFiles?.length) {
    addRow(`${d.missingGpsFiles.length} without GPS · kept for stitching`, false);
  }
  const infoBits = [];
  if (d.estimatedGsdCm) infoBits.push(`~${d.estimatedGsdCm} cm/px est.`);
  if (d.cameras?.length) infoBits.push(d.cameras.join(', '));
  if (d.maxGapSeconds != null && d.maxGapSeconds > 15) infoBits.push(`max gap ${d.maxGapSeconds}s`);
  if (infoBits.length) addRow(infoBits.join(' · '), false);
  box.hidden = !box.children.length;
}

/** Notify once when a background reconstruction finishes or fails. */
function notifyCompletion(state) {
  for (const [m, run] of Object.entries(state.runs || {})) {
    const key = `${state.id}/${m}`;
    const prev = lastStatus[key];
    lastStatus[key] = run.status;
    if (prev === 'running' && run.status !== 'running') {
      const label = `${state.name}: ${modeNames[m]} ${run.status}`;
      document.title = `Field Atlas · ${label}`;
      if ('Notification' in window && Notification.permission === 'granted') {
        new Notification(label);
      }
    }
  }
  const running = Object.values(state.runs || {}).find(r => r.status === 'running');
  if (running) {
    const pct = running.progress?.percent ?? 5;
    document.title = `${pct}% · Field Atlas · ${state.name}`;
  } else if (!Object.values(lastStatus).includes('running')) {
    document.title = state?.name ? `${state.name} · Field Atlas` : 'Field Atlas · Property mapping';
  }
}

/** Refresh controls and expose verified products and persistent extra outputs. */
function render() {
  const mode = selected(),
    run = survey?.runs[mode];
  const running = run?.status === 'running';
  const complete = run?.status === 'complete' && !run.stale;
  const activeMode = survey?.activeMode;
  const locked = Boolean(activeMode) || Object.values(survey?.runs || {}).some(r => r.status === 'running');
  const count = survey?.photos.filter(p => !p.excluded).length || 0;
  const local = count > 0 && survey.positioned === false;
  el('resolutionRow').hidden = local;
  el('locationMode').textContent = !count
    ? 'GPS optional. Add photos to see available outputs.'
    : local
      ? 'Image only · no reliable GPS. Download a TIFF and PNG without location or scale. For mapped output, try original camera JPEGs with GPS at 3 or more locations.'
      : 'GPS detected · check the finished GeoTIFF against known landmarks.';
  for (const item of modes) item.disabled = item.value === 'full' && local && !survey.runs.full;
  if (local && mode === 'full' && !run) {
    modes.find(item => item.value === 'ortho').checked = true;
    return render();
  }

  // Banner when another mode is running
  if (activeMode && activeMode !== mode) {
    el('banner').hidden = false;
    const msg = document.createElement('span');
    msg.textContent = `${modeNames[activeMode]} is currently running.`;
    const jump = document.createElement('button');
    jump.textContent = 'View active run';
    jump.onclick = () => {
      modes.find(m => m.value === activeMode).checked = true;
      render();
    };
    el('banner').replaceChildren(msg, jump);
  } else {
    el('banner').hidden = true;
  }

  el('deleteSurvey').hidden = !survey || locked || uploading;
  el('stale').textContent = run?.stale
    ? 'Selection changed. These files reflect the previous build. Rebuild to apply changes.'
    : '';
  for (const id of ['auto', 'folder', 'import', 'boundaryBtn', 'clearBoundary', 'resolution', 'autoBoundary', 'height', 'preset', 'angle']) {
    if (el(id)) el(id).disabled = uploading || locked;
  }
  el('interval').disabled = uploading;
  el('progress').hidden = el('cancel').hidden = !uploading;
  el('name').disabled = uploading || locked;
  el('flightHeight').disabled = uploading || locked;
  for (const id of ['new', 'history']) el(id).disabled = uploading;

  // Boundary pill
  const bRing = survey?.boundary?.coordinates?.[0];
  el('boundaryInfo').hidden = !bRing;
  if (bRing) {
    const area = polygonAreaM2(bRing.slice(0, -1));
    el('boundaryText').textContent = `Clip boundary: ${bRing.length - 1} vertices · ${(area / 4046.856).toFixed(2)} ac`;
  }

  // Low disk warning
  const estNeedGiB = Math.max(0.5, (count * (mode === 'full' ? 0.09 : 0.03)));
  const freeGiB = survey?.free ? survey.free / 1073741824 : null;
  if (freeGiB !== null && freeGiB < Math.max(4, estNeedGiB * 2)) {
    el('diskWarn').hidden = false;
    el('diskWarn').textContent = `Low disk space (${freeGiB.toFixed(1)} GiB free). Estimated need ~${estNeedGiB.toFixed(1)} GiB.`;
  } else {
    el('diskWarn').hidden = true;
  }

  // Archive cleanup row
  const archBytes = survey?.archiveBytes || 0;
  el('archiveRow').hidden = !survey || archBytes < 1048576 || locked;
  if (!el('archiveRow').hidden) {
    el('archiveText').textContent = `${mb(archBytes)} of old builds on disk`;
  }

  renderDiagnostics();
  gallery();
  reviewPanel(run);
  el('title').textContent = survey?.name || 'New survey';
  el('storage').textContent = freeGiB !== null ? `${freeGiB.toFixed(1)} GiB free · Local` : 'Local processing';
  el('counts').hidden = !survey;
  el('counts').textContent = survey ? `${count} selected · ${points().length} with GPS` : '';
  el('checks').textContent = [
    ...(survey?.errors || []),
    ...(survey?.warnings || []),
    ...(run?.errors || []),
    run?.info?.renderWarning,
    run?.info?.clipError,
    run?.info?.previewError
  ]
    .filter(Boolean)
    .join(' ');
  const busy = survey?.busy && !running;
  const runOptsMatch =
    complete &&
    (local || (String(run.options?.resolution ?? 'auto') === el('resolution').value &&
      Boolean(run.options?.autoBoundary) === el('autoBoundary').checked));
  el('run').disabled =
    uploading || !survey || (!running && local && mode === 'full') || (!running && (!!survey.errors?.length || busy || runOptsMatch));
  el('run').textContent = running
    ? 'Stop processing'
    : busy
      ? 'Processor in use'
      : runOptsMatch
        ? 'Processing complete'
        : run?.stale
          ? 'Rebuild selected media'
          : run
            ? complete
              ? 'Rebuild with new settings'
              : 'Retry processing'
            : mode === 'ortho' && local
              ? 'Stitch photos'
              : `Build ${modeNames[mode].toLowerCase()}`;
  const alignment = run?.info?.alignment;
  if (alignment && (alignment.used < run.inputCount || alignment.components > 1)) {
    el('checks').textContent += ' Check for missing coverage or separate reconstructions.';
  }
  const prog = run?.progress;
  const seconds = run?.started ? Math.max(0, Math.round((run.ended || Date.now() / 1000) - run.started)) : 0;
  el('runProgress').hidden = !run;
  if (run) {
    const pct = running ? prog?.percent ?? 5 : run.status === 'complete' ? 100 : prog?.percent ?? 0;
    el('runProgressFill').style.width = `${pct}%`;
    const eta = running ? ' · You can close this tab and reopen the survey later.' : '';
    el('phase').textContent = `${running ? prog?.label || 'Processing' : run.status} (${pct}%) · ${Math.floor(seconds / 60)}m ${seconds % 60}s${eta}`;
  }
  el('logs').hidden = !run?.log;
  el('log').textContent = run?.log || '';
  el('log').scrollTop = el('log').scrollHeight;
  const canClip = run?.files?.ortho && survey.boundary && !run.stale && !locked &&
    (!run.info?.clipped || JSON.stringify(run.boundary) !== JSON.stringify(survey.boundary));
  el('clipMap').hidden = !canClip;
  el('clipMap').onclick = async () => {
    const id = survey.id;
    el('clipMap').disabled = true;
    el('clipMap').textContent = 'Clipping a copy…';
    try {
      await request(`${endpoint()}/${mode}/clip`, JSON.stringify({started: run.started}));
      if (id === survey?.id) {
        message();
        await openSurvey(id, false);
      }
    } catch (error) {
      if (id === survey?.id) message(error.message);
    } finally {
      el('clipMap').textContent = 'Apply boundary to existing map';
      el('clipMap').disabled = false;
    }
  };
  el('outputs').replaceChildren();
  if (alignment) {
    const summary = document.createElement('small');
    summary.textContent =
      `${alignment.used} of ${run.inputCount || count} photos aligned · ${alignment.components} component${alignment.components === 1 ? '' : 's'}`;
    el('outputs').append(summary);
  }
  if (run?.status === 'complete') {
    const all = document.createElement('a');
    all.href = `${endpoint()}/${mode}/bundle`;
    all.download = '';
    all.textContent = 'Download all files · ZIP ↓';
    el('outputs').append(all);
  }
  for (const [key, size] of Object.entries(run?.files || {})) {
    if (!products[key]) continue;
    const link = document.createElement('a');
    link.href = `${endpoint()}/${mode}/${key}`;
    link.download = '';
    link.textContent = products[key];
    const raster = run.info?.[key];
    if ((key === 'ortho' || key === 'mosaic') && raster) {
      link.title = 'Download at full resolution';
      link.textContent += ` · ${raster.width} × ${raster.height} px`;
    }
    const note = document.createElement('span');
    note.textContent = `${mb(size)} ↓`;
    link.append(note);
    if (key === 'ortho' || key === 'mosaic') {
      link.className = 'main-download';
      el('outputs').prepend(link);
    } else el('outputs').append(link);
  }
  for (const [key, size] of Object.entries(run?.extras || {})) {
    if (!extraLabels[key]) continue;
    const link = document.createElement('a');
    link.href = `${endpoint()}/${mode}/${key}`;
    link.download = '';
    const oldClip = key.endsWith('clipped') &&
      JSON.stringify(run.boundary) !== JSON.stringify(survey.boundary);
    link.textContent = extraLabels[key] + (oldClip ? ' · previous boundary' : '');
    const note = document.createElement('span');
    note.textContent = `${mb(size)} ↓`;
    link.append(note);
    el('outputs').append(link);
  }
  if (run?.files?.mosaic) {
    const note = document.createElement('small');
    note.textContent = 'For visual planning only. Do not measure distances or place on a basemap without control points.';
    el('outputs').append(note);
  }
  if (run?.files?.ortho) {
    const note = document.createElement('small');
    note.textContent =
      'Check seams and known distances. Pixel size alone cannot establish positional accuracy.';
    el('outputs').append(note);
  }
  draw();
  plan();
}

/** Switch projects without letting an earlier polling request overwrite the selection. */
let revision = 0;
async function openSurvey(id, reset = true) {
  const ticket = ++revision;
  clearTimeout(timer);
  try {
    const result = id ? await request(`/api/${id}`) : null;
    if (ticket !== revision) return;
    survey = result;
    if (survey) notifyCompletion(survey);
    if (reset) {
      heightEdited = false;
      el('lightbox').hidden = true;
      page = 0;
      surfaceMode = false;
      measurePts = [];
      measuring = false;
      el('measureBtn').setAttribute('aria-pressed', 'false');
      el('search').value = '';
      el('filter').value = 'all';
      message();
      el('upload').textContent = '';
      el('name').value = survey?.name || '';
      const h = survey?.height || Number(el('height').value) || 32;
      el('flightHeight').value = h;
      el('height').value = h;
      if (survey) {
        el('angle').value = survey.fov ?? 82.1;
        el('preset').value = cameraPreset()?.value ?? 'custom';
      }
      el('resolution').value = survey?.resolution || 'auto';
      el('autoBoundary').checked = Boolean(survey?.autoBoundary);
      const active = modes.find(m => survey?.runs[m.value]?.status === 'running');
      const latest = modes.filter(m => survey?.runs[m.value]).sort(
        (a, b) => survey.runs[b.value].started - survey.runs[a.value].started
      )[0];
      const preferred = active || latest || modes[0];
      preferred.checked = true;
      el('history').value = id;
      localStorage.setItem('atlas-id', id);
      updateMeasureBar();
    }
    render();
    if (survey?.busy) timer = setTimeout(() => openSurvey(id, false), 2500);
  } catch (error) {
    message(error.message);
    if (!reset && ticket === revision) timer = setTimeout(() => openSurvey(id, false), 5000);
  }
}

/** Populate the local project switcher with status cues. */
async function historyList() {
  const list = await request('/api');
  el('history').replaceChildren(
    new Option('New survey', ''),
    ...list.map(item => {
      const tag =
        item.status === 'running'
          ? ' ● running'
          : item.status === 'complete'
            ? ' ✓'
            : item.status === 'failed'
              ? ' !'
              : '';
      return new Option(`${item.name}${tag} (${item.photoCount || 0})`, item.id);
    })
  );
  el('history').value = survey?.id || '';
  return list;
}

/** Save editable survey settings (name, height, resolution, autoBoundary, boundary). */
async function saveSettings(patch) {
  if (!survey) return;
  try {
    const id = survey.id;
    const updated = await request(`${endpoint()}/settings`, JSON.stringify(patch));
    if (survey?.id !== id) return false;
    survey = updated;
    await historyList();
    render();
    message();
    return true;
  } catch (err) {
    message(err.message);
    return false;
  }
}

async function createSurvey() {
  const name = el('name').value.trim() || 'Survey ' + new Date().toLocaleString();
  survey = await request('/api', JSON.stringify({
    name,
    height: Number(el('flightHeight').value) || 32,
    fov: Number(el('angle').value) || 82.1,
    resolution: el('resolution').value,
    autoBoundary: el('autoBoundary').checked
  }));
  localStorage.setItem('atlas-id', survey.id);
  await historyList();
}

/** Handle a GeoJSON boundary polygon upload. */
async function importBoundary(file) {
  try {
    el('upload').textContent = '';
    const raw = JSON.parse(await file.text());
    if (!raw || typeof raw !== 'object') throw Error('Choose a GeoJSON polygon.');
    if (!survey) await createSurvey();
    if (!(await saveSettings({boundary: raw}))) return false;
    el('upload').textContent = `Boundary loaded from ${file.name}.`;
    return true;
  } catch (err) {
    message(`Could not load boundary: ${err.message}`);
  }
}

/** Send one original at a time, pre-scanning JPEGs client-side first. */
async function upload(input) {
  const files = [...input];
  if (el('import').disabled || uploading || !files.length) return;
  const geoFiles = files.filter(f => /\.geojson$/i.test(f.name) ||
    (files.length === 1 && /\.json$/i.test(f.name)));
  if (geoFiles.length > 1) message('Multiple boundaries found. Add one separately.');
  const boundaryOK = !geoFiles.length || (geoFiles.length === 1 && await importBoundary(geoFiles[0]));
  const boundaryError = boundaryOK ? '' : el('error').textContent;
  const mediaFiles = files
    .filter(f => /\.(jpe?g|mp4|mov|m4v|webm|avi|mkv|srt)$/i.test(f.name))
    .sort((a, b) => Number(/\.srt$/i.test(b.name)) - Number(/\.srt$/i.test(a.name)));
  if (!mediaFiles.length) {
    if (!geoFiles.length)
      message('Choose JPEG photos, supported videos, DJI SRT subtitles or a GeoJSON boundary.');
    return;
  }
  cancel = false;
  el('progress').max = mediaFiles.length;
  el('progress').value = 0;
  let added = 0,
    srtCount = 0,
    srtPositions = 0,
    duplicates = 0;
  const rejected = [];
  const skippedExt = files.length - mediaFiles.length - geoFiles.length;
  uploading = true;
  clearTimeout(timer);
  revision++;
  message();
  try {
    render();
    el('upload').textContent = 'Checking JPEG metadata locally…';
    const pre = await prescanJpegs(mediaFiles);
    if (pre.total && !pre.invalid && pre.relAlts.length) {
      const med = [...pre.relAlts].sort((a, b) => a - b)[Math.floor(pre.relAlts.length / 2)];
      if (!survey && !heightEdited && med > 1 && med <= 500) {
        el('flightHeight').value = Math.round(med * 10) / 10;
        el('height').value = el('flightHeight').value;
      }
    }
    if (!survey) await createSurvey();
    for (const [index, file] of mediaFiles.entries()) {
      if (cancel) break;
      el('upload').textContent = `Importing ${index + 1} of ${mediaFiles.length} · ${file.name}`;
      try {
        const name = relativePaths.get(file) || file.webkitRelativePath || file.name;
        const result = await request(`${endpoint()}/photo`, file, {
          'X-Name': encodeURIComponent(name),
          'X-Interval': el('interval').value
        });
        if (result.srt) {
          srtCount++;
          srtPositions += result.positions || 0;
        } else {
          duplicates += result.skipped || 0;
          added += result.added || 0;
        }
        el('progress').value = index + 1;
      } catch (error) {
        rejected.push(`${file.name} (${error.message})`);
      }
    }
  } catch (error) {
    message(error.message);
  } finally {
    uploading = false;
    el('photos').value = el('directory').value = '';
    const parts = [
      cancel && 'Batch stopped',
      added && `${added} frames added`,
      srtCount && `${srtCount} SRT subtitle${srtCount === 1 ? '' : 's'} loaded (${srtPositions} GPS fixes)`,
      duplicates && `${duplicates} duplicate${duplicates === 1 ? '' : 's'} skipped`,
      skippedExt > 0 && `${skippedExt} unsupported files skipped`,
      rejected.length && `${rejected.length} rejected: ${rejected.slice(0, 3).join('; ')}`
    ].filter(Boolean);
    el('upload').textContent = parts.join(' · ') || 'No new media added.';
    if (survey) {
      await historyList();
      await openSurvey(survey.id, false);
    } else render();
    if (!boundaryOK) message(`Photos kept. Boundary skipped. ${boundaryError}`);
    if (boundaryOK && el('auto').checked && added && !cancel && !rejected.length) {
      if (survey?.warnings?.length || !survey?.positioned) {
        el('upload').textContent += ` · Auto-start paused: ${survey.warnings?.[0] || 'Check location data.'} Review and click ${el('run').textContent}.`;
      } else if (!el('run').disabled) {
        el('run').click();
      }
    }
  }
}

el('run').onclick = async () => {
  const mode = selected();
  const stop = survey.runs[mode]?.status === 'running';
  if (stop && !window.confirm('Stop this run and keep the project for retry?')) return;
  if (!stop && 'Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
  const id = survey.id;
  revision++;
  clearTimeout(timer);
  message();
  el('run').disabled = true;
  try {
    const body = stop
      ? ''
      : JSON.stringify({
          resolution: survey.positioned ? el('resolution').value : 'auto',
          autoBoundary: survey.positioned && el('autoBoundary').checked
        });
    await request(`${endpoint()}/${stop ? 'stop' : 'start'}/${mode}`, body);
  } catch (error) {
    message(error.message);
  }
  if (id === survey?.id) await openSurvey(id, false);
};
el('new').onclick = () => openSurvey('');
el('history').onchange = event => openSurvey(event.target.value);
el('fit').onclick = () => draw(true);
el('import').onclick = () => el('photos').click();
el('photos').onchange = event => upload(event.target.files);
el('folder').onclick = () => el('directory').click();
el('directory').onchange = e => upload(e.target.files);
el('boundaryBtn').onclick = () => el('boundaryFile').click();
el('boundaryFile').onchange = e => {
  if (e.target.files[0]) importBoundary(e.target.files[0]);
  e.target.value = '';
};
el('clearBoundary').onclick = () => saveSettings({boundary: null});
el('cancel').onclick = () => {
  cancel = true;
};
el('deleteSurvey').onclick = async () => {
  if (!survey || !window.confirm(`Permanently delete "${survey.name}" and all its local files?`)) return;
  try {
    await request(`${endpoint()}/delete`, '{}');
    localStorage.setItem('atlas-id', '');
    await historyList();
    await openSurvey('');
  } catch (err) {
    message(err.message);
  }
};
el('pruneBtn').onclick = async () => {
  if (!survey || !window.confirm('Delete archived older builds to free disk space? Current results and originals stay safe.')) return;
  try {
    const res = await request(`${endpoint()}/prune`, '{}');
    survey = res;
    if (res.pruned) el('upload').textContent = `Freed ${mb(res.pruned.bytes)} across ${res.pruned.runs} old build(s).`;
    render();
  } catch (err) {
    message(err.message);
  }
};
el('name').onchange = () => {
  if (survey && el('name').value.trim()) saveSettings({name: el('name').value.trim()});
};
let heightEdited = false;
el('flightHeight').oninput = () => {
  heightEdited = true;
  el('height').value = el('flightHeight').value;
  plan();
};
el('flightHeight').onchange = () => {
  const v = Number(el('flightHeight').value);
  if (survey && v >= 1 && v <= 500) saveSettings({height: v});
};
el('height').oninput = () => {
  heightEdited = true;
  el('flightHeight').value = el('height').value;
  plan();
};
el('height').onchange = () => {
  const v = Number(el('height').value);
  if (survey && v >= 1 && v <= 500) saveSettings({height: v});
};
el('resolution').onchange = () => {
  if (survey) saveSettings({resolution: el('resolution').value});
  else render();
};
el('autoBoundary').onchange = () => {
  if (survey) saveSettings({autoBoundary: el('autoBoundary').checked});
  else render();
};
el('preset').onchange = () => {
  if (el('preset').value !== 'custom') {
    el('angle').value = el('preset').value;
    plan();
    el('angle').onchange();
  }
};
el('angle').onchange = () => {
  if (survey && el('angle').value && el('angle').validity.valid) {
    saveSettings({fov: Number(el('angle').value)});
  }
};
el('angle').oninput = () => {
  const match = cameraPreset();
  el('preset').value = match ? match.value : 'custom';
  plan();
};
for (const input of document.querySelectorAll('#front, #side')) input.oninput = plan;
for (const mode of modes)
  mode.onchange = () => {
    surfaceMode = false;
    render();
  };

el('measureBtn').onclick = () => {
  measuring = !measuring;
  if (!measuring) measurePts = [];
  el('measureBtn').setAttribute('aria-pressed', String(measuring));
  updateMeasureBar();
  draw(false);
};

// Full-window drag-and-drop so dropping outside the button never navigates away.
window.addEventListener('dragenter', e => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  dragDepth++;
  el('dropOverlay').hidden = false;
});
window.addEventListener('dragover', e => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) el('dropOverlay').hidden = true;
});
async function readEntry(entry, files) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    relativePaths.set(file, entry.fullPath.replace(/^\//, ''));
    files.push(file);
    return;
  }
  const reader = entry.createReader();
  while (true) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!batch.length) return;
    for (const child of batch) await readEntry(child, files);
  }
}

window.addEventListener('drop', async e => {
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragDepth = 0;
  el('dropOverlay').hidden = true;
  if (uploading || el('import').disabled) return message('Wait for the current batch or build to finish.');
  const entries = [...e.dataTransfer.items].map(item => item.webkitGetAsEntry?.());
  if (!entries.some(item => item?.isDirectory)) return upload(e.dataTransfer.files);
  const files = [];
  try {
    el('upload').textContent = 'Reading folder…';
    for (const entry of entries) if (entry) await readEntry(entry, files);
    if (!files.length) throw Error('No readable files found.');
    await upload(files);
  } catch (error) {
    message(`Could not read folder. Try Add folder. ${error.message}`);
  }
});

loadCalcPrefs();
historyList()
  .then(list =>
    openSurvey(list.find(item => item.id === localStorage.getItem('atlas-id'))?.id || '')
  )
  .catch(error => message(error.message));

function labelFor(photo) {
  return (
    (photo.name || photo.file) +
    (photo.seconds == null ? '' : ' · ' + photo.seconds.toFixed(2) + ' s')
  );
}

function tile(photo) {
  const card = document.createElement('div'),
    thumbBtn = document.createElement('button'),
    img = document.createElement('img'),
    badges = document.createElement('div'),
    label = document.createElement('label'),
    checkbox = document.createElement('input'),
    hint = document.createElement('small');
  const d = survey?.diagnostics || {};
  card.className = 'tile';
  thumbBtn.type = 'button';
  thumbBtn.className = 'thumb-btn';
  img.alt = 'Inspect ' + labelFor(photo);
  img.loading = 'lazy';
  img.src = endpoint() + '/thumb/' + photo.file;
  thumbBtn.append(img);
  thumbBtn.onclick = () => openLightboxByFile(photo.file);
  badges.className = 'badges';
  const addBadge = (text, warn = false) => {
    const span = document.createElement('span');
    span.className = 'badge' + (warn ? ' warn' : '');
    span.textContent = text;
    badges.append(span);
  };
  if (!photo.point) addBadge('No GPS', true);
  if (d.altitudeOutlierFiles?.includes(photo.file)) addBadge(`${photo.relAlt ?? photo.alt} m`, true);
  else if (photo.relAlt != null) addBadge(`${photo.relAlt} m`);
  if (d.nonNadirFiles?.includes(photo.file)) addBadge(`${photo.pitch}°`, true);
  if (d.blurryFiles?.includes(photo.file)) addBadge('Soft', true);
  checkbox.type = 'checkbox';
  checkbox.checked = !photo.excluded;
  checkbox.dataset.file = photo.file;
  checkbox.disabled = Boolean(survey.busy || uploading);
  checkbox.onchange = () => choose([photo.file], !checkbox.checked);
  label.append(checkbox, labelFor(photo));
  hint.textContent = photo.point ? 'GPS recorded' : 'GPS missing';
  card.append(thumbBtn, badges, label, hint);
  return card;
}

async function choose(files, excluded) {
  const id = survey.id;
  for (const box of document.querySelectorAll('.tile input')) box.disabled = true;
  try {
    const result = await request(endpoint() + '/selection', JSON.stringify({files, excluded}));
    if (id !== survey?.id) return;
    selectionVersion++;
    survey = result;
    render();
    message();
    if (!el('lightbox').hidden) renderLightbox();
  } catch (e) {
    message(e.message);
  } finally {
    const states = new Map(survey?.photos.map(p => [p.file, !p.excluded]));
    for (const box of document.querySelectorAll('.tile input')) {
      box.disabled = !!(survey?.busy || uploading);
      box.checked = states.get(box.dataset.file);
    }
  }
}

function filteredMatches() {
  if (!survey) return [];
  const d = survey.diagnostics || {};
  const query = el('search').value.toLowerCase();
  const filter = el('filter').value;
  const sort = el('sort').value;
  const list = survey.photos.filter(
    p =>
      labelFor(p).toLowerCase().includes(query) &&
      (filter === 'all' ||
        (filter === 'video' && p.seconds != null) ||
        (filter === 'gps' && !p.point) ||
        (filter === 'alt' && d.altitudeOutlierFiles?.includes(p.file)) ||
        (filter === 'pitch' && d.nonNadirFiles?.includes(p.file)) ||
        (filter === 'blur' && d.blurryFiles?.includes(p.file)) ||
        (filter === 'excluded' && p.excluded))
  );
  if (sort === 'time') return photoOrder(list);
  if (sort === 'name') return [...list].sort((a, b) => labelFor(a).localeCompare(labelFor(b)));
  if (sort === 'alt')
    return [...list].sort((a, b) => (b.relAlt ?? b.alt ?? -9999) - (a.relAlt ?? a.alt ?? -9999));
  if (sort === 'sharp') return [...list].sort((a, b) => (b.sharpness ?? -1) - (a.sharpness ?? -1));
  return list;
}

function gallery() {
  el('gallery').hidden = !survey?.photos.length;
  if (!survey) return;
  const matches = filteredMatches();
  lightboxList = matches;
  page = Math.max(0, Math.min(page, Math.ceil(matches.length / 24) - 1));
  el('grid').replaceChildren(...matches.slice(page * 24, page * 24 + 24).map(tile));
  el('included').textContent =
    survey.photos.filter(p => !p.excluded).length + ' of ' + survey.photos.length + ' included';
  el('previous').disabled = page === 0;
  el('next').disabled = (page + 1) * 24 >= matches.length;
  el('pages').textContent = matches.length
    ? 'Page ' + (page + 1) + ' of ' + Math.ceil(matches.length / 24)
    : 'No matching photos';
  el('include').textContent = `Include ${matches.length}`;
  el('exclude').textContent = `Exclude ${matches.length}`;
  el('exclude').disabled = el('include').disabled = !matches.length || !!(survey.busy || uploading);
  for (const name of ['exclude', 'include'])
    el(name).onclick = () =>
      choose(
        matches.map(p => p.file),
        name === 'exclude'
      );
}
el('previous').onclick = () => {
  page--;
  gallery();
};
el('next').onclick = () => {
  page++;
  gallery();
};
el('search').oninput = el('filter').onchange = el('sort').onchange = () => {
  page = 0;
  gallery();
};

// Lightbox modal with keyboard navigation and quick include/exclude.
function openLightboxByFile(file) {
  lightboxList = filteredMatches();
  let idx = lightboxList.findIndex(p => p.file === file);
  if (idx < 0) {
    lightboxList = survey.photos;
    idx = lightboxList.findIndex(p => p.file === file);
  }
  if (idx < 0) return;
  lightboxIndex = idx;
  el('lightbox').hidden = false;
  renderLightbox();
}
function renderLightbox() {
  const p = lightboxList[lightboxIndex];
  if (!p) return;
  const fresh = survey.photos.find(x => x.file === p.file) || p;
  el('lbTitle').textContent = `${labelFor(fresh)} (${lightboxIndex + 1}/${lightboxList.length})`;
  el('lbImg').src = `${endpoint()}/original/${fresh.file}`;
  el('lbOriginal').href = `${endpoint()}/original/${fresh.file}`;
  el('lbInclude').checked = !fresh.excluded;
  el('lbInclude').disabled = Boolean(survey.busy || uploading);
  el('lbInclude').onchange = () => choose([fresh.file], !el('lbInclude').checked);
  el('lbPrev').disabled = lightboxIndex <= 0;
  el('lbNext').disabled = lightboxIndex >= lightboxList.length - 1;
  const bits = [];
  if (fresh.point) bits.push(`${fresh.point[1].toFixed(6)}, ${fresh.point[0].toFixed(6)}`);
  else bits.push('No GPS');
  if (fresh.relAlt != null) bits.push(`Rel alt ${fresh.relAlt} m`);
  else if (fresh.alt != null) bits.push(`Alt ${fresh.alt} m`);
  if (fresh.pitch != null) bits.push(`Pitch ${fresh.pitch}°`);
  if (fresh.sharpness != null) bits.push(`Sharpness ${fresh.sharpness}`);
  if (fresh.captured) bits.push(fresh.captured.replace('T', ' '));
  el('lbMeta').textContent = bits.join(' · ');
}
el('lbClose').onclick = () => {
  el('lightbox').hidden = true;
};
el('lbPrev').onclick = () => {
  if (lightboxIndex > 0) {
    lightboxIndex--;
    renderLightbox();
  }
};
el('lbNext').onclick = () => {
  if (lightboxIndex < lightboxList.length - 1) {
    lightboxIndex++;
    renderLightbox();
  }
};
window.addEventListener('keydown', e => {
  if (el('lightbox').hidden) return;
  if (e.key === 'Escape') el('lightbox').hidden = true;
  if (e.key === 'ArrowLeft') el('lbPrev').click();
  if (e.key === 'ArrowRight') el('lbNext').click();
  if ((e.key === 'e' || e.key === 'E') && !el('lbInclude').disabled) {
    el('lbInclude').checked = !el('lbInclude').checked;
    el('lbInclude').onchange();
  }
});

function mapView(isDsm = false) {
  viewTicket++;
  activeEditor?.close();
  activeEditor = null;
  surfaceMode = isDsm;
  el('geo').hidden = true;
  el('flat').hidden = false;
  el('mapTab').setAttribute('aria-pressed', String(!isDsm));
  el('dsmTab').setAttribute('aria-pressed', String(isDsm));
  el('cloudTab').setAttribute('aria-pressed', 'false');
  el('cloudTab').disabled = false;
}

function renderAlignedLinks(url, run) {
  const extras = run?.extras || {};
  const map = {
    alignedmap: 'Map',
    alignedcloud: 'Original cloud',
    alignedsurface: 'Surface',
    placement: 'Model offset JSON'
  };
  const present = Object.entries(map).filter(([k]) => extras[k]);
  if (!present.length) {
    el('adjusted').textContent = '';
    return;
  }
  el('adjusted').textContent = 'Aligned copies · ';
  for (const [product, label] of present) {
    const link = document.createElement('a');
    link.href = `${url}/${product}`;
    link.textContent = `${label} ↓`;
    el('adjusted').append(link);
  }
}

function reviewPanel(run) {
  const key = [survey?.id, selected(), run?.started, run?.ended].join('/');
  const url = run ? `${endpoint()}/${selected()}` : null;
  el('dsmTab').hidden = !run?.extras?.dsmpreview;
  el('views').hidden = !run?.files?.cloud && !run?.extras?.dsmpreview;
  if (reviewKey === key) {
    for (const box of document.querySelectorAll('#trace input'))
      box.disabled = !!(survey?.busy || uploading);
    if (run?.extras?.alignedmap || run?.extras?.placement) renderAlignedLinks(url, run);
    return;
  }
  reviewKey = key;
  mapView(false);
  reference = run?.alignmentMeta || null;
  el('correct').checked = false;
  el('blendLabel').hidden = !reference;
  el('matched').hidden = !reference?.fit;
  el('comparison').textContent = reference
    ? formatComparison(reference)
    : '';
  el('adjusted').textContent = '';
  el('georef').hidden = !run?.info?.bounds;
  if (!run?.info?.bounds) return;
  renderAlignedLinks(url, run);
  const [w, s, e, n] = run.info.bounds;
  el('location').textContent =
    `Map center · ${((s + n) / 2).toFixed(6)}, ${((w + e) / 2).toFixed(6)} · ${run.info.ortho.crs}`;
  const analyze = action => request(`${url}/${action}`, JSON.stringify({started: run.started}));
  el('compare').disabled = false;
  el('compare').onclick = async () => {
    el('compare').disabled = true;
    el('comparison').textContent = 'Checking reference features…';
    try {
      const data = await analyze('compare');
      if (reviewKey !== key) return;
      reference = data;
      compareVersion++;
      el('correct').checked = false;
      el('comparison').textContent = formatComparison(data);
      el('matched').hidden = !data.fit;
      el('blendLabel').hidden = false;
      draw(true);
    } catch (err) {
      if (reviewKey === key) el('comparison').textContent = err.message;
    } finally {
      if (reviewKey === key) el('compare').disabled = false;
    }
  };
  el('align').onclick = async () => {
    if (!el('correct').checked) {
      el('comparison').textContent = 'Preview and verify the shift before creating copies.';
      return;
    }
    el('align').disabled = true;
    el('adjusted').textContent = 'Writing copies…';
    try {
      await analyze('align');
      if (reviewKey !== key) return;
      await openSurvey(survey.id, false);
    } catch (err) {
      if (reviewKey === key) el('adjusted').textContent = err.message;
    } finally {
      el('align').disabled = false;
    }
  };
}

function formatComparison(data) {
  const fit = data.fit;
  return (
    `${data.provider} · ` +
    (fit
      ? `${fit.inliers} matches · ${fit.east.toFixed(2)} m east, ${fit.north.toFixed(2)} m north · median residual ${fit.residualM.toFixed(2)} m · scale ratio ${fit.scale.toFixed(4)}. Verify stable features before applying.`
      : 'No reliable match. GPS retained. Slide to compare landmarks.')
  );
}

el('mapTab').onclick = () => {
  mapView(false);
  draw(false);
};
el('dsmTab').onclick = () => {
  mapView(true);
  draw(false);
};
el('resetView').onclick = () => (activeEditor ? activeEditor.fit() : draw(true));
el('cloudTab').onclick = async () => {
  if (activeEditor) return;
  const key = reviewKey;
  const ticket = ++viewTicket;
  const url = `${endpoint()}/${selected()}`;
  const run = survey.runs[selected()];
  const analyze = (action, data = {}) =>
    request(`${url}/${action}`, JSON.stringify({...data, started: run.started}));
  el('cloudTab').disabled = true;
  el('geo').hidden = false;
  el('flat').hidden = true;
  el('globe').hidden = true;
  el('editor').textContent = 'Loading 3D point cloud preview…';
  try {
    const meta = await analyze('review');
    const [response, savedRecipe] = await Promise.all([
      fetch(`${url}/points`),
      request(`${url}/recipe`).catch(() => ({recipe: null}))
    ]);
    const data = new DataView(await response.arrayBuffer());
    if (ticket !== viewTicket) return;
    if (!response.ok || data.byteLength !== meta.count * 20)
      throw Error('Incomplete cloud preview.');
    const cloudPoints = Array.from({length: meta.count}, (_, i) => {
      const at = i * 20;
      return {
        i,
        position: [4, 8, 12].map(j => data.getFloat32(at + j, true)),
        color: [16, 17, 18].map(j => data.getUint8(at + j)),
        score: data.getUint8(at + 19)
      };
    });
    el('globe').hidden = false;
    el('mapTab').setAttribute('aria-pressed', 'false');
    el('dsmTab').setAttribute('aria-pressed', 'false');
    el('cloudTab').setAttribute('aria-pressed', 'true');
    activeEditor = editor({
      host: el('editor'),
      canvas: el('globe'),
      points: cloudPoints,
      meta,
      key,
      initialRecipe: savedRecipe?.recipe || null,
      saveRecipe: recipe => analyze('recipe', {recipe}).catch(err => message(`Edits saved in this browser only. ${err.message}`)),
      onTrace: () => analyze('trace'),
      inspect: async (p, panel) => {
        const details = await analyze('pick', {index: p.i});
        if (ticket !== viewTicket) return;
        const gps = details.gps;
        const coords = gps
          ? `${gps[1].toFixed(7)}, ${gps[0].toFixed(7)}`
          : details.xyz
              .slice(0, 2)
              .map(x => x.toFixed(2))
              .join(', ');
        const grid = document.createElement('div');
        grid.className = 'source-grid';
        const files = new Set(details.files);
        const matched = survey.photos.filter(photo => files.has(photo.file));
        grid.append(...matched.map(tile));
        panel.replaceChildren(
          `${coords} · Z ${details.xyz[2].toFixed(2)} m · ` +
            (matched.length
              ? `${matched.length} recorded views. Uncheck to exclude from the next build.`
              : meta.traceStatus === 'pending'
                ? 'Source view index not built yet. Use "Index source views" above.'
                : 'Source unavailable. No unique camera record for this point.'),
          grid
        );
      },
      save: async recipe => {
        const result = await analyze('clean', recipe);
        if (ticket === viewTicket) {
          const link = document.createElement('a');
          link.href = `${url}/cleaned`;
          link.download = '';
          link.click();
          openSurvey(survey.id, false);
        }
        return result;
      }
    });
  } catch (e) {
    if (ticket === viewTicket) {
      mapView(false);
      message(e.message);
    }
  } finally {
    if (ticket === viewTicket) el('cloudTab').disabled = false;
  }
};
