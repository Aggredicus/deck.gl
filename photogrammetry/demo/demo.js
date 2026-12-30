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
  if (view.byteLength !== 540000) throw Error('Incomplete point sample');
  return Array.from({length: view.byteLength / 9}, (_, i) => {
    const offset = 9 * i;
    return {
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
    const cloudZoom = Math.log2(Math.min(width / 160, height / 124));
    viewer = new deck.Deck({
      parent: byId('map'),
      controller: cloud ? true : {dragRotate: false, touchRotate: false},
      views: cloud ? new deck.OrbitView({orbitAxis: 'Z'}) : new deck.MapView(),
      initialViewState: cloud
        ? {
            target: [0, 0, 0],
            rotationX: 48,
            rotationOrbit: 25,
            zoom: cloudZoom,
            minZoom: cloudZoom - 2,
            maxZoom: cloudZoom + 5
          }
        : {longitude, latitude, zoom, maxZoom: 23},
      layers: cloud
        ? [
            new deck.PointCloudLayer({
              id: 'cloud',
              data: points,
              getPosition: p => p.position,
              getColor: p => p.color,
              pointSize: 2.1,
              coordinateSystem: 'cartesian',
              material: false
            })
          ]
        : mapLayers(),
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
  byId('fit').onclick = () => show(current);
  pins.onchange = () => viewer.setProps({layers: mapLayers()});
  await show('ortho');
  let timer;
  window.addEventListener('resize', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (!byId('map').hidden) show(current);
    }, 180);
  });
}
initialize().catch(fallback);
