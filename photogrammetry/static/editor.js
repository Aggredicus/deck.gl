/** The local workstation and public sample use the same preview, tools and edit recipe. */
export function editor({host, canvas, points, meta, inspect, save, key}) {
  const deck = window.deck;
  host.innerHTML = `
 <div class="edit-row"><label>Point tool<select id="tool"><option value="inspect">Find photos</option><option value="remove">Erase</option><option value="restore">Restore</option></select></label>
 <label>Brush radius<select id="radius"><option value="0">One point</option><option value="0.25">25 cm</option><option value="1">1 m</option><option value="3">3 m</option><option value="10">10 m</option></select></label>
 <label>Noise filter<select id="noise"><option value="256">Off</option><option value="80">Gentle</option><option value="45" selected>Automatic</option><option value="25">Strong</option></select></label>
 <label>Min Z (m)<input type="number" step="any" id="low" placeholder="Any"></label><label>Max Z (m)<input type="number" step="any" id="high" placeholder="Any"></label></div>
 <div class="edit-row"><label><input type="checkbox" id="marked" checked> Show removed in coral</label><button id="undo">Undo</button><button id="redo">Redo</button><button id="resetEdit">Clear edits</button></div>
 <p id="countEdit"></p>
 <div id="trace" aria-live="polite">Click a point to inspect its contributing photos. Drag to orbit and scroll to zoom.</div>
 <div class="edit-row"><button class="export" id="saveEdit">Export cleaned ${save ? 'LAZ' : 'sample · PLY'} ↓</button><span id="saved" role="status"></span></div>`;
  const get = id => host.querySelector('#' + id);
  const storage = 'field-atlas-edit-' + key;
  let recipe = JSON.parse(localStorage.getItem(storage) || 'null') || {
    threshold: 45,
    low: null,
    high: null,
    strokes: []
  };
  const undo = [],
    redo = [];
  let chosen,
    visible,
    ticket = 0;
  const zoom = Math.log2(
    (Math.min(canvas.clientWidth, canvas.clientHeight) / Math.max(...meta.span)) * 0.92
  );
  const initialViewState = {
    target: [0, 0, 0],
    rotationX: 42,
    rotationOrbit: 18,
    zoom,
    minZoom: zoom - 3,
    maxZoom: zoom + 8
  };
  const viewer = new deck.Deck({
    parent: canvas,
    controller: true,
    views: new deck.OrbitView({orbitAxis: 'Z'}),
    initialViewState,
    pickingRadius: 5,
    onError: () => {
      get('trace').textContent = '3D preview needs WebGL 2. Try hardware acceleration.';
    }
  });
  // Pick the nearest visible projected point, including on devices without GPU readback.
  let start;
  const down = e => {
    start = e.isPrimary && e.button === 0 ? [e.clientX, e.clientY] : null;
  };
  const up = e => {
    if (!start || !e.isPrimary || Math.hypot(start[0] - e.clientX, start[1] - e.clientY) > 5)
      return;
    start = null;
    const view = viewer.getViewports()[0];
    if (!view) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left,
      y = e.clientY - rect.top;
    let best,
      dist = e.pointerType === 'touch' ? 144 : 36,
      depth = Infinity;
    for (const point of get('marked').checked ? points : visible) {
      const [u, v, z] = view.project(point.position);
      const d = (u - x) ** 2 + (v - y) ** 2;
      if (z < -1 || z > 1) continue;
      if (d <= 5.76 && dist <= 5.76 ? z < depth : d < dist) {
        best = point;
        dist = d;
        depth = z;
      }
    }
    if (best) select(best);
  };
  canvas.addEventListener('pointerdown', down, true);
  canvas.addEventListener('pointerup', up, true);
  function draw() {
    const data = get('marked').checked ? points : visible;
    const layers = [
      new deck.PointCloudLayer({
        id: 'review',
        data,
        getPosition: p => p.position,
        getColor: p => (p.hidden ? [255, 107, 90] : p.color),
        pointSize: 2.4,
        coordinateSystem: 'cartesian',
        material: false,
        updateTriggers: {getColor: [recipe, chosen]}
      })
    ];
    if (chosen)
      layers.push(
        new deck.PointCloudLayer({
          id: 'focus',
          data: [chosen],
          getPosition: p => p.position,
          getColor: [255, 246, 76],
          pointSize: 8,
          coordinateSystem: 'cartesian',
          material: false,
          parameters: {depthCompare: 'always'}
        })
      );
    viewer.setProps({layers});
  }
  function refresh() {
    get('low').value = recipe.low ?? '';
    get('high').value = recipe.high ?? '';
    get('noise').value = recipe.threshold;
    get('undo').disabled = !undo.length;
    get('redo').disabled = !redo.length;
    get('saved').textContent = '';
    const {low, high, threshold} = recipe;
    for (const p of points) {
      const z = meta.center[2] + p.position[2];
      p.hidden = p.score >= threshold || (low !== null && z < low) || (high !== null && z > high);
    }
    for (const {i, r, keep} of recipe.strokes) {
      const [x, y, z] = points[i].position;
      if (!r) points[i].hidden = !keep;
      else
        for (const p of points) {
          const [a, b, c] = p.position;
          if ((a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2 <= r * r) p.hidden = !keep;
        }
    }
    visible = points.filter(p => !p.hidden);
    get('countEdit').textContent =
      (points.length - visible.length).toLocaleString() +
      ' of ' +
      points.length.toLocaleString() +
      ' preview points marked · ' +
      (save
        ? 'Filters apply to all ' + meta.total.toLocaleString() + ' points on export.'
        : 'Sample only. Rebuild with your selection in the local app.');
    get('saveEdit').disabled = !visible.length;
    localStorage.setItem(storage, JSON.stringify(recipe));
    draw();
  }
  function change(next) {
    undo.push(recipe);
    redo.length = 0;
    recipe = next;
    refresh();
  }
  function select(p) {
    chosen = p;
    const mode = get('tool').value;
    if (mode !== 'inspect') {
      const stroke = {i: p.i, r: Number(get('radius').value), keep: mode === 'restore'};
      change({...recipe, strokes: [...recipe.strokes, stroke]});
    } else draw();
    const trace = get('trace');
    const panel = document.createElement('div');
    trace.replaceChildren(panel);
    panel.textContent = 'Looking up camera observations…';
    const id = ++ticket;
    inspect(p, panel).catch(e => {
      if (ticket === id) panel.textContent = e.message;
    });
  }
  get('noise').onchange = () => change({...recipe, threshold: Number(get('noise').value)});
  for (const name of ['low', 'high'])
    get(name).onchange = () =>
      change({...recipe, [name]: get(name).value === '' ? null : Number(get(name).value)});
  get('marked').onchange = draw;
  get('undo').onclick = () => {
    redo.push(recipe);
    recipe = undo.pop();
    refresh();
  };
  get('redo').onclick = () => {
    undo.push(recipe);
    recipe = redo.pop();
    refresh();
  };
  get('resetEdit').onclick = () => change({threshold: 256, low: null, high: null, strokes: []});
  get('saveEdit').onclick = async () => {
    const status = get('saved');
    const button = get('saveEdit');
    button.disabled = true;
    status.textContent = 'Writing a separate copy…';
    const current = recipe;
    try {
      if (save) {
        const result = await save(current);
        status.textContent =
          result.kept.toLocaleString() +
          ' kept · ' +
          result.removed.toLocaleString() +
          ' removed' +
          (current !== recipe ? ' · earlier settings' : '');
      } else {
        const header = [
          'ply',
          'format ascii 1.0',
          'comment EPSG 32615 metres',
          'element vertex ' + visible.length,
          'property double x',
          'property double y',
          'property double z',
          'property uchar red',
          'property uchar green',
          'property uchar blue',
          'end_header',
          ''
        ].join('\n');
        const body = visible
          .map(p =>
            [...p.position.map((n, i) => (n + meta.center[i]).toFixed(2)), ...p.color].join(' ')
          )
          .join('\n');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob([header, body, '\n']));
        a.download = 'brighton-cleaned.ply';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
        status.textContent = 'Exported ' + visible.length.toLocaleString() + ' points';
      }
    } catch (error) {
      status.textContent = error.message;
    } finally {
      button.disabled = !visible.length;
    }
  };
  refresh();
  return {
    fit: () => viewer.setProps({initialViewState: {...initialViewState}}),
    close: () => {
      ticket++;
      canvas.removeEventListener('pointerdown', down, true);
      canvas.removeEventListener('pointerup', up, true);
      viewer.finalize();
      canvas.replaceChildren();
      host.replaceChildren();
    }
  };
}
