import {editor} from './editor.js';
let active;
/** Read one control in the standalone Pages viewer. */
const byId = id => document.getElementById(id);
const scene = byId('scene');
const pins = byId('pins');
const sliders = ['height', 'front', 'side'].map(byId);
let flight;
let points;
let viewer;
let current = 'ortho';
let revision = 0;

/** Use the same 4:3 nadir footprint and trigger interval as the local planner. */
function calculate() {
  const [height, front, side] = sliders.map(slider => slider.valueAsNumber);
  const diagonal = 2 * height * Math.tan((82.1 * Math.PI) / 360);
  const step = diagonal * 0.6 * (1 - front / 100);
  const lane = diagonal * 0.8 * (1 - side / 100);
  byId('heightOut').textContent = height + ' m';
  byId('frontOut').textContent = front + '%';
  byId('sideOut').textContent = side + '%';
  byId('step').textContent = step.toFixed(1) + ' m';
  byId('lane').textContent = lane.toFixed(1) + ' m';
  byId('speed').textContent =
    'At a 2-second photo interval, aim for ' +
    (Math.floor(step * 5) / 10).toFixed(1) +
    ' m/s or slower.';
}

/** Load centimeter offsets and RGB values from a subsample of the real LAZ. */
async function loadCloud() {
  const response = await fetch('cloud.bin');
  if (!response.ok) throw Error('Point sample unavailable');
  const view = new DataView(await response.arrayBuffer());
  if (view.byteLength !== 780000) throw Error('Incomplete point sample');
  return Array.from({length: view.byteLength / 13}, (_, i) => {
    const offset = 13 * i;
    return {
      i,
      score: view.getUint8(offset + 9),
      mask: view.getUint16(offset + 10, true) + (view.getUint8(offset + 12) << 16),
      position: [0, 2, 4].map(n => view.getInt16(offset + n, true) / 100),
      color: [6, 7, 8].map(n => view.getUint8(offset + n))
    };
  });
}

/** Create the orthophoto and toggle the original GPS centers independently. */
function mapLayers() {
  const deck = window.deck;
  return [
    new deck.BitmapLayer({
      id: 'orthophoto',
      image: byId('poster'),
      bounds: flight.bounds,
      _imageCoordinateSystem: 'cartesian'
    }),
    new deck.ScatterplotLayer({
      id: 'positions',
      data: flight.centers,
      visible: pins.checked,
      getPosition: p => p,
      getRadius: 5,
      radiusUnits: 'pixels',
      getFillColor: [224, 255, 131],
      stroked: true,
      getLineColor: [15, 43, 33],
      getLineWidth: 2,
      lineWidthUnits: 'pixels'
    })
  ];
}

/** Keep the image and calculator usable without graphics acceleration. */
function fallback() {
  revision++;
  byId('poster').hidden = false;
  byId('map').hidden = true;
  byId('overlay').hidden = true;
  byId('north').hidden = false;
  byId('hint').textContent = 'Static image · Interactive view unavailable';
  byId('ortho').setAttribute('aria-pressed', 'true');
  byId('cloud').setAttribute('aria-pressed', 'false');
  for (const id of ['fit', 'ortho', 'cloud']) byId(id).disabled = true;
}

/** Fit the selected dataset on first visit, reset and viewport changes. */
async function show(mode) {
  const ticket = ++revision;
  current = mode;
  const cloud = mode === 'cloud';
  const deck = window.deck;
  for (const id of ['ortho', 'cloud']) byId(id).setAttribute('aria-pressed', String(id === mode));
  active?.close();
  active = null;
  byId('editor').hidden = !cloud;
  byId('overlay').hidden = cloud;
  byId('north').hidden = cloud;
  try {
    if (cloud && !points) {
      byId('hint').textContent = 'Loading the 3D sample…';
      points = await loadCloud();
    }
    if (ticket !== revision) return;
    viewer?.finalize();
    byId('map').replaceChildren();
    const width = scene.clientWidth;
    const height = scene.clientHeight;
    const [west, south, east, north] = flight.bounds;
    const {longitude, latitude, zoom} = new deck.WebMercatorViewport({width, height}).fitBounds(
      [
        [west, south],
        [east, north]
      ],
      {padding: 21, maxZoom: 22}
    );
    if (cloud) {
      viewer = null;
      active = editor({
        host: byId('editor'),
        canvas: byId('map'),
        points,
        key: 'brighton-2',
        meta: {center: [576705, 5188170, 162], span: [135, 124, 23]},
        inspect: inspectSample
      });
      byId('poster').hidden = true;
      byId('hint').textContent = '60,000 sampled points · Click to find photos';
      return;
    }
    viewer = new deck.Deck({
      parent: byId('map'),
      controller: {dragRotate: false, touchRotate: false},
      initialViewState: {longitude, latitude, zoom, maxZoom: 23},
      layers: mapLayers(),
      onError: () => {
        if (ticket === revision) fallback();
      },
      onAfterRender: () => {
        if (ticket === revision) byId('poster').hidden = true;
      }
    });
    byId('hint').textContent = cloud
      ? '60,000 sampled points · Drag to orbit'
      : 'Drag to pan · Scroll or pinch to zoom';
  } catch {
    if (ticket === revision) fallback();
  }
}

/** Initialize only public sample resources. No project API or upload endpoint is used. */
async function initialize() {
  for (const slider of sliders) slider.oninput = calculate;
  byId('defaults').onclick = () => {
    for (const slider of sliders) slider.value = slider.defaultValue;
    calculate();
  };
  calculate();
  const response = await fetch('flight.json');
  flight = await response.json();
  await byId('poster').decode();
  byId('ortho').onclick = () => show('ortho');
  byId('cloud').onclick = () => show('cloud');
  byId('fit').onclick = () => (active ? active.fit() : show(current));
  pins.onchange = () => viewer.setProps({layers: mapLayers()});
  await show('ortho');
  let timer;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!byId('map').hidden && !active) show(current);
    }, 180);
  });
}
initialize().catch(fallback);

async function inspectSample(p, panel) {
  const excluded = new Set(JSON.parse(localStorage.getItem('sample-exclusions') || '[]'));
  const group = document.createElement('div');
  group.className = 'sources';
  const summary = document.createElement('small');
  const update = () => {
    summary.textContent =
      18 -
      excluded.size +
      ' of 18 included for a future build · Demo selections stay in this browser.';
    localStorage.setItem('sample-exclusions', JSON.stringify([...excluded]));
  };
  for (let i = 0; i < 18; i++) {
    if (!(p.mask & (1 << i))) continue;
    const label = document.createElement('label'),
      box = document.createElement('input'),
      thumb = document.createElement('span');
    thumb.className = 'camera';
    thumb.style.backgroundPosition = (i % 3) * 50 + '% ' + Math.floor(i / 3) * 20 + '%';
    box.type = 'checkbox';
    box.checked = !excluded.has(i);
    box.onchange = () => {
      if (box.checked) excluded.delete(i);
      else excluded.add(i);
      update();
    };
    label.append(thumb, box, 'DJI_00' + (i + 18) + '.JPG');
    group.append(label);
  }
  const reset = document.createElement('button');
  reset.textContent = 'Include all photos';
  reset.onclick = () => {
    excluded.clear();
    update();
    for (const box of group.querySelectorAll('input')) box.checked = true;
  };
  panel.replaceChildren(
    'Recorded views · ' +
      (p.position[0] + 576705).toFixed(2) +
      ' E, ' +
      (p.position[1] + 5188170).toFixed(2) +
      ' N · UTM 15N',
    group,
    summary,
    reset
  );
  update();
}
