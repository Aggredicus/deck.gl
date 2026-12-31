/** Shared 3D point cloud reviewer and non-destructive noise editor. */
export function editor({host, canvas, points, meta, inspect, save, key, initialRecipe, saveRecipe, onTrace}) {
  const deck = window.deck;
  host.innerHTML = `
 <div class="edit-row"><label>Point tool<select id="tool"><option value="inspect">Find photos</option><option value="remove">Erase</option><option value="restore">Restore</option></select></label>
 <label>Brush radius<select id="radius"><option value="0">One point</option><option value="0.25">25 cm</option><option value="1" selected>1 m</option><option value="3">3 m</option><option value="10">10 m</option></select></label>
 <label>Noise filter<select id="noise"><option value="256">Off</option><option value="80">Gentle</option><option value="45" selected>Automatic</option><option value="25">Strong</option></select></label>
 <label>Min Z (m)<input type="number" step="any" id="low" placeholder="Any"></label><label>Max Z (m)<input type="number" step="any" id="high" placeholder="Any"></label></div>
 <div class="edit-row"><label><input type="checkbox" id="marked" checked> Show removed in coral</label><button id="undo">Undo</button><button id="redo">Redo</button><button id="resetEdit">Clear edits</button><button id="traceBtn" hidden>Index source views</button><small class="brush-hint">Tip: Hold Shift + drag to paint Erase/Restore</small></div>
 <p id="countEdit"></p>
 <div id="trace" aria-live="polite">Click a point to inspect its contributing photos. Drag to orbit and scroll to zoom.</div>
 <div class="edit-row"><button class="export" id="saveEdit">Export cleaned ${save ? 'LAZ' : 'sample · PLY'} ↓</button><span id="saved" role="status"></span></div>`;
  const get = id => host.querySelector('#' + id);
  const storage = 'field-atlas-edit-' + key;
  let recipe = initialRecipe ||
    JSON.parse(localStorage.getItem(storage) || 'null') || {
      threshold: 45,
      low: null,
      high: null,
      strokes: []
    };
  const undo = [],
    redo = [];
  let chosen,
    visible,
    ticket = 0,
    painting = false,
    strokeBatch = [],
    lastPaint = 0,
    saveTimer = null;

  // Projected brush preview ring overlay positioned over the canvas.
  const ring = document.createElement('div');
  ring.className = 'brush-ring';
  ring.hidden = true;
  canvas.style.position = 'relative';
  canvas.append(ring);

  const traceBtn = get('traceBtn');
  if (onTrace && meta.traceStatus === 'pending') {
    traceBtn.hidden = false;
    traceBtn.onclick = async () => {
      traceBtn.disabled = true;
      traceBtn.textContent = 'Indexing views…';
      try {
        const updated = await onTrace();
        meta.traceStatus = updated.traceStatus || 'ready';
        traceBtn.hidden = true;
        get('trace').textContent = 'Source views indexed. Click any point to see contributing photos.';
      } catch (err) {
        traceBtn.disabled = false;
        traceBtn.textContent = 'Index source views';
        get('trace').textContent = err.message;
      }
    };
  }

  const zoom = Math.log2(
    (Math.min(canvas.clientWidth || 640, canvas.clientHeight || 420) / Math.max(...meta.span, 1)) * 0.92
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

  function pickAt(clientX, clientY, pointerType) {
    const view = viewer.getViewports()[0];
    if (!view) return null;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left,
      y = clientY - rect.top;
    let best = null,
      dist = pointerType === 'touch' ? 144 : 36,
      depth = Infinity;
    const source = get('marked').checked ? points : visible;
    for (let k = 0; k < source.length; k++) {
      const point = source[k];
      const [u, v, z] = view.project(point.position);
      if (z < -1 || z > 1) continue;
      const dx = u - x,
        dy = v - y;
      const d = dx * dx + dy * dy;
      if (d <= 5.76 && dist <= 5.76 ? z < depth : d < dist) {
        best = point;
        dist = d;
        depth = z;
      }
    }
    return best;
  }

  function updateRing(e) {
    const mode = get('tool').value;
    const radiusM = Number(get('radius').value);
    if (mode === 'inspect' || !radiusM) {
      ring.hidden = true;
      return;
    }
    const view = viewer.getViewports()[0];
    if (!view) return;
    const rect = canvas.getBoundingClientRect();
    const p1 = view.project([0, 0, 0]);
    const p2 = view.project([radiusM, 0, 0]);
    const pxRadius = Math.max(8, Math.min(260, Math.hypot(p2[0] - p1[0], p2[1] - p1[1])));
    ring.hidden = false;
    ring.style.width = `${pxRadius * 2}px`;
    ring.style.height = `${pxRadius * 2}px`;
    ring.style.left = `${e.clientX - rect.left}px`;
    ring.style.top = `${e.clientY - rect.top}px`;
    ring.dataset.mode = mode;
  }

  let start;
  const down = e => {
    const mode = get('tool').value;
    if (e.isPrimary && e.button === 0 && e.shiftKey && mode !== 'inspect') {
      painting = true;
      strokeBatch = [];
      e.stopPropagation();
      const hit = pickAt(e.clientX, e.clientY, e.pointerType);
      if (hit) applyBrush(hit, true);
      return;
    }
    start = e.isPrimary && e.button === 0 ? [e.clientX, e.clientY] : null;
  };
  const move = e => {
    updateRing(e);
    if (!painting) return;
    e.stopPropagation();
    const now = performance.now();
    if (now - lastPaint < 45) return;
    lastPaint = now;
    const hit = pickAt(e.clientX, e.clientY, e.pointerType);
    if (hit) applyBrush(hit, true);
  };
  const leave = () => {
    ring.hidden = true;
  };
  const up = e => {
    if (painting) {
      painting = false;
      if (strokeBatch.length) {
        change({...recipe, strokes: [...recipe.strokes, ...strokeBatch]});
        strokeBatch = [];
      }
      start = null;
      return;
    }
    if (!start || !e.isPrimary || Math.hypot(start[0] - e.clientX, start[1] - e.clientY) > 5) {
      start = null;
      return;
    }
    start = null;
    const best = pickAt(e.clientX, e.clientY, e.pointerType);
    if (best) select(best);
  };
  canvas.addEventListener('pointerdown', down, true);
  canvas.addEventListener('pointermove', move, true);
  canvas.addEventListener('pointerleave', leave, true);
  canvas.addEventListener('pointerup', up, true);

  function applyBrush(p, batch = false) {
    const mode = get('tool').value;
    const stroke = {i: p.i, r: Number(get('radius').value), keep: mode === 'restore'};
    if (batch) {
      strokeBatch.push(stroke);
      // Preview immediate effect without pushing undo stack per frame.
      const [x, y, z] = points[p.i].position;
      const r2 = stroke.r * stroke.r;
      if (!stroke.r) points[p.i].hidden = !stroke.keep;
      else {
        for (let k = 0; k < points.length; k++) {
          const q = points[k];
          const [a, b, c] = q.position;
          if ((a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2 <= r2) q.hidden = !stroke.keep;
        }
      }
      visible = points.filter(pt => !pt.hidden);
      draw();
      return;
    }
    change({...recipe, strokes: [...recipe.strokes, stroke]});
  }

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
        updateTriggers: {getColor: [recipe, chosen, strokeBatch.length]}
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
  function persist() {
    localStorage.setItem(storage, JSON.stringify(recipe));
    if (saveRecipe) {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => {
        saveTimer = null;
        saveRecipe(recipe);
      }, 400);
    }
  }
  function refresh(changed = true) {
    get('low').value = recipe.low ?? '';
    get('high').value = recipe.high ?? '';
    get('noise').value = recipe.threshold;
    get('undo').disabled = !undo.length;
    get('redo').disabled = !redo.length;
    get('saved').textContent = '';
    const {low, high, threshold} = recipe;
    for (let k = 0; k < points.length; k++) {
      const p = points[k];
      const z = meta.center[2] + p.position[2];
      p.hidden = p.score >= threshold || (low !== null && z < low) || (high !== null && z > high);
    }
    for (const {i, r, keep} of recipe.strokes) {
      if (!points[i]) continue;
      const [x, y, z] = points[i].position;
      if (!r) points[i].hidden = !keep;
      else {
        const r2 = r * r;
        for (let k = 0; k < points.length; k++) {
          const p = points[k];
          const [a, b, c] = p.position;
          if ((a - x) ** 2 + (b - y) ** 2 + (c - z) ** 2 <= r2) p.hidden = !keep;
        }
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
    if (changed) persist();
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
      // Skip expensive camera-observation lookup while brushing noise.
      applyBrush(p, false);
      return;
    }
    draw();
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
  get('tool').onchange = () => {
    ring.hidden = true;
  };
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
  refresh(false);
  return {
    fit: () => viewer.setProps({initialViewState: {...initialViewState}}),
    close: () => {
      ticket++;
      clearTimeout(saveTimer);
      if (saveTimer !== null) saveRecipe(recipe);
      canvas.removeEventListener('pointerdown', down, true);
      canvas.removeEventListener('pointermove', move, true);
      canvas.removeEventListener('pointerleave', leave, true);
      canvas.removeEventListener('pointerup', up, true);
      ring.remove();
      viewer.finalize();
      canvas.replaceChildren();
      host.replaceChildren();
    }
  };
}
