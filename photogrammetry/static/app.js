import {editor} from './editor.js';
/** Local survey controls and map state. */
const el = id => document.getElementById(id);
const modes = [...document.querySelectorAll('input[name=mode]')];
const products = {
  ortho: 'Orthophoto · GeoTIFF',
  cloud: 'Point cloud · LAZ',
  model: 'Textured 3D · GLB',
  surface: 'Surface · GeoTIFF',
  report: 'Quality report · PDF',
  preview: 'Preview · PNG'
};
let survey,
  timer,
  viewer,
  mapKey,
  uploading = false;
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

/** Estimate a nadir footprint from the diagonal field of view and 4:3 aspect. */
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
  el('estimate').textContent =
    `Take a photo every ${step.toFixed(1)} m. Space passes ${lane.toFixed(1)} m apart. At 2 s intervals, aim for at most ${(Math.floor(step * 5) / 10).toFixed(1)} m/s.`;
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

/** Fit EXIF positions or display the north-up, Web Mercator preview without external tiles. */
function draw(fit = false) {
  const data = points();
  const run = survey?.runs[selected()];
  const bounds = run?.info?.bounds;
  const key = [
    survey?.id,
    selected(),
    data.length,
    run?.ended,
    selectionVersion,
    reference?.provider
  ].join('/');
  const image = bounds ? `${endpoint()}/${selected()}/preview` : null;
  const show = Boolean(data.length || image);
  el('diagram').toggleAttribute('hidden', show);
  el('map').hidden = !show;
  el('tools').hidden = !show;
  el('sample').hidden = show;
  el('mapTitle').textContent = image ? 'Orthophoto' : show ? 'Photo positions' : 'Capture grid';
  if (!show) {
    viewer?.finalize();
    viewer = null;
    mapKey = null;
    el('fallback').hidden = true;
    el('legend').textContent = 'Illustration only · Flat ground';
    return;
  }
  const raster = run?.info?.ortho;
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
          [survey.photos.length, 'Photos'],
          [data.length, 'GPS tags'],
          [`${survey.height} m`, 'Planned AGL']
        ]
  );
  if (key === mapKey && !fit) return;
  mapKey = key;
  if (!fit) el('markers').checked = !image;
  el('markers').disabled = !image;
  el('legend').textContent = image ? `Source · ${raster.crs}` : 'GPS centers · Check for gaps';
  el('fallback').hidden = true;
  const fallback = () => {
    if (key !== mapKey) return;
    el('map').hidden = true;
    el('tools').hidden = true;
    el('legend').textContent = image
      ? 'Image preview · WebGL unavailable'
      : 'WebGL unavailable · GPS counts below';
    if (image) {
      el('fallback').src = image;
      el('fallback').hidden = false;
    }
  };
  try {
    const deck = window.deck;
    const xs = data.map(p => p.point[0]),
      ys = data.map(p => p.point[1]);
    const [west, south, east, north] = bounds || [
      xs.reduce((a, b) => Math.min(a, b), Infinity),
      ys.reduce((a, b) => Math.min(a, b), Infinity),
      xs.reduce((a, b) => Math.max(a, b), -Infinity),
      ys.reduce((a, b) => Math.max(a, b), -Infinity)
    ];
    const viewport = new deck.WebMercatorViewport({
      width: el('panel').clientWidth,
      height: el('panel').clientHeight
    });
    const {longitude, latitude, zoom} = viewport.fitBounds(
      [
        [west, south],
        [east, north]
      ],
      {padding: 34, maxZoom: 21, minExtent: 0.00001}
    );
    const layers = () =>
      [
        reference &&
          new deck.BitmapLayer({
            id: 'aerial',
            image: endpoint() + '/' + selected() + '/reference?' + compareVersion,
            bounds,
            _imageCoordinateSystem: 'cartesian'
          }),
        image &&
          new deck.BitmapLayer({
            id: 'orthophoto',
            image,
            opacity: reference ? el('blend').value / 100 : 1,
            bounds: reference?.fit && el('correct').checked ? reference.adjusted : bounds,
            _imageCoordinateSystem: 'cartesian'
          }),
        el('markers').checked &&
          new deck.ScatterplotLayer({
            id: 'captures',
            data,
            getPosition: p => p.point,
            getRadius: 5,
            radiusUnits: 'pixels',
            getFillColor: [219, 249, 135],
            stroked: true,
            getLineColor: [12, 47, 37],
            getLineWidth: 1.5,
            lineWidthUnits: 'pixels',
            pickable: true
          })
      ].filter(Boolean);
    const props = {
      initialViewState: {longitude, latitude, zoom, maxZoom: 23},
      layers: layers(),
      onError: fallback
    };
    if (!viewer) {
      viewer = new deck.Deck({
        parent: el('map'),
        controller: true,
        getTooltip: ({object}) => object && labelFor(object),
        ...props
      });
    } else viewer.setProps(props);
    el('markers').onchange =
      el('blend').oninput =
      el('correct').onchange =
        () => viewer.setProps({layers: layers()});
  } catch {
    fallback();
  }
}

/** Refresh controls and expose only verified products. */
function render() {
  const mode = selected(),
    run = survey?.runs[mode];
  const running = run?.status === 'running';
  const complete = run?.status === 'complete' && !run.stale;
  const locked = Object.values(survey?.runs || {}).some(r => r.status === 'running');
  const count = survey?.photos.filter(p => !p.excluded).length || 0;
  el('stale').textContent = run?.stale
    ? 'Selection changed. These files reflect the previous build. Rebuild to apply changes.'
    : '';
  el('auto').disabled = uploading || locked;
  el('folder').disabled = uploading || locked;
  el('interval').disabled = uploading;
  el('progress').hidden = el('cancel').hidden = !uploading;
  el('import').disabled = uploading || locked;
  gallery();
  reviewPanel(run);
  el('title').textContent = survey?.name || 'New survey';
  el('storage').textContent = survey?.free
    ? `${(survey.free / 1073741824).toFixed(1)} GiB free · Local`
    : 'Local processing';
  el('name').disabled = Boolean(survey) || uploading;
  el('height').disabled = Boolean(survey) || uploading;
  for (const id of ['new', 'history']) el(id).disabled = uploading;
  el('counts').hidden = !survey;
  el('counts').textContent = survey ? `${count} selected · ${points().length} with GPS` : '';
  el('checks').textContent = [
    ...(survey?.errors || []),
    ...(survey?.warnings || []),
    ...(run?.errors || []),
    run?.info?.previewError
  ]
    .filter(Boolean)
    .join(' ');
  const busy = survey?.busy && !running;
  el('run').disabled =
    uploading || !survey || (!running && (!!survey.errors?.length || busy || complete));
  el('run').textContent = running
    ? 'Stop processing'
    : busy
      ? 'Processor in use'
      : complete
        ? 'Processing complete'
        : run?.stale
          ? 'Rebuild selected media'
          : run
            ? 'Retry processing'
            : mode === 'quick'
              ? 'Build orthophoto'
              : 'Build full survey';
  const alignment = run?.info?.alignment;
  if (alignment && (alignment.used < run.inputCount || alignment.components > 1)) {
    el('checks').textContent += ' Check for missing coverage or separate reconstructions.';
  }
  const stage = run?.log?.match(/Running [\w-]+ stage/g)?.at(-1);
  const seconds = run ? Math.max(0, Math.round((run.ended || Date.now() / 1000) - run.started)) : 0;
  el('phase').textContent = run
    ? `${running ? stage || 'Processing' : run.status} · ${Math.floor(seconds / 60)}m ${seconds % 60}s`
    : '';
  el('logs').hidden = !run?.log;
  el('log').textContent = run?.log || '';
  el('log').scrollTop = el('log').scrollHeight;
  el('outputs').replaceChildren();
  if (alignment) {
    const summary = document.createElement('small');
    summary.textContent =
      alignment.used +
      ' of ' +
      (run.inputCount || count) +
      ' photos aligned · ' +
      alignment.components +
      ' component' +
      (alignment.components === 1 ? '' : 's');
    el('outputs').append(summary);
  }
  if (run?.status === 'complete') {
    const all = document.createElement('a');
    all.href = endpoint() + '/' + mode + '/bundle';
    all.download = '';
    all.textContent = 'Download all files · ZIP ↓';
    el('outputs').append(all);
  }
  for (const [key, size] of Object.entries(run?.files || {})) {
    const link = document.createElement('a');
    link.href = `${endpoint()}/${mode}/${key}`;
    link.download = '';
    link.textContent = products[key];
    const note = document.createElement('span');
    note.textContent = `${mb(size)} ↓`;
    link.append(note);
    el('outputs').append(link);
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
    if (reset) {
      page = 0;
      el('search').value = '';
      el('filter').value = 'all';
      message();
      el('upload').textContent = '';
      el('name').value = survey?.name || '';
      el('height').value = survey?.height || 32;
      const active = modes.find(m => survey?.runs[m.value]?.status === 'running');
      (active || modes[survey?.runs.quick && !survey?.runs.full ? 0 : 1]).checked = true;
      el('history').value = id;
      localStorage.setItem('atlas-id', id);
    }
    render();
    if (survey?.busy) timer = setTimeout(() => openSurvey(id, false), 2500);
  } catch (error) {
    message(error.message);
    if (!reset && ticket === revision) timer = setTimeout(() => openSurvey(id, false), 5000);
  }
}

/** Populate the local project switcher. */
async function historyList() {
  const list = await request('/api');
  el('history').replaceChildren(
    new Option('New survey', ''),
    ...list.map(item => new Option(item.name, item.id))
  );
  el('history').value = survey?.id || '';
  return list;
}

/** Send one original at a time, skipping duplicate bytes and retaining rejected names. */
async function upload(input) {
  const files = [...input];
  if (el('import').disabled) return;
  if (uploading || !files.length) return;
  const photos = files
    .filter(f => /\.(jpe?g|mp4|mov|m4v|webm|avi|mkv|srt)$/i.test(f.name))
    .sort((a, b) => Number(/\.srt$/i.test(b.name)) - Number(/\.srt$/i.test(a.name)));
  if (!photos.length)
    return message('Choose JPEG photos, supported videos or matching DJI subtitle files.');
  cancel = false;
  el('progress').max = photos.length;
  el('progress').value = 0;
  let added = 0;
  uploading = true;
  clearTimeout(timer);
  revision++;
  message();
  const rejected = [];
  let duplicates = 0;
  try {
    render();
    if (!survey) {
      const name = el('name').value.trim() || 'Survey ' + new Date().toLocaleString();
      survey = await request('/api', JSON.stringify({name, height: Number(el('height').value)}));
      localStorage.setItem('atlas-id', survey.id);
      await historyList();
    }
    for (const [index, file] of photos.entries()) {
      if (cancel) break;
      el('upload').textContent = `Reading ${index + 1} of ${photos.length} · ${file.name}`;
      try {
        const name = file.webkitRelativePath || file.name;
        const result = await request(endpoint() + '/photo', file, {
          'X-Name': encodeURIComponent(name),
          'X-Interval': el('interval').value
        });
        duplicates += result.skipped || 0;
        added += result.added || 0;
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
    el('upload').textContent = [
      cancel && 'Batch stopped',
      added && added + ' frames added',
      duplicates && `${duplicates} duplicates skipped`,
      files.length - photos.length && `${files.length - photos.length} unsupported files skipped`,
      rejected.length && `${rejected.length} rejected. ${rejected.slice(0, 3).join(' ')}`
    ]
      .filter(Boolean)
      .join(' · ');
    if (survey) await openSurvey(survey.id, false);
    else render();
    if (
      el('auto').checked &&
      added &&
      !cancel &&
      !rejected.length &&
      !el('run').disabled &&
      !survey.warnings.length
    )
      el('run').click();
  }
}

el('run').onclick = async () => {
  const mode = selected();
  const stop = survey.runs[mode]?.status === 'running';
  if (stop && !window.confirm('Stop this run and keep the project for retry?')) return;
  const id = survey.id;
  revision++;
  clearTimeout(timer);
  message();
  el('run').disabled = true;
  try {
    await request(`${endpoint()}/${stop ? 'stop' : 'start'}/${mode}`, '');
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
el('import').ondragover = event => {
  event.preventDefault();
  el('import').classList.add('drag');
};
el('import').ondragleave = () => el('import').classList.remove('drag');
el('import').ondrop = event => {
  event.preventDefault();
  el('import').classList.remove('drag');
  upload(event.dataTransfer.files);
};
for (const mode of modes) mode.onchange = render;
el('folder').onclick = () => el('directory').click();
el('directory').onchange = e => upload(e.target.files);
el('cancel').onclick = () => {
  cancel = true;
};
for (const input of document.querySelectorAll('.fields input')) input.oninput = plan;
historyList()
  .then(list =>
    openSurvey(list.find(item => item.id === localStorage.getItem('atlas-id'))?.id || '')
  )
  .catch(error => message(error.message));

let page = 0,
  selectionVersion = 0,
  cancel = false,
  activeEditor,
  reviewKey,
  reference,
  compareVersion = 0,
  viewTicket = 0;
function labelFor(photo) {
  return (
    (photo.name || photo.file) +
    (photo.seconds == null ? '' : ' · ' + photo.seconds.toFixed(2) + ' s')
  );
}
function tile(photo) {
  const card = document.createElement('div'),
    link = document.createElement('a'),
    img = document.createElement('img'),
    label = document.createElement('label'),
    checkbox = document.createElement('input'),
    hint = document.createElement('small');
  card.className = 'tile';
  link.href = endpoint() + '/original/' + photo.file;
  link.target = '_blank';
  link.rel = 'noopener';
  img.alt = 'Inspect ' + labelFor(photo);
  img.loading = 'lazy';
  img.src = endpoint() + '/thumb/' + photo.file;
  link.append(img);
  checkbox.type = 'checkbox';
  checkbox.checked = !photo.excluded;
  checkbox.dataset.file = photo.file;
  checkbox.disabled = Boolean(survey.busy || uploading);
  checkbox.onchange = () => choose([photo.file], !checkbox.checked);
  label.append(checkbox, labelFor(photo));
  hint.textContent = photo.point ? 'GPS recorded' : 'GPS missing';
  card.append(link, label, hint);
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
function gallery() {
  el('gallery').hidden = !survey?.photos.length;
  if (!survey) return;
  const query = el('search').value.toLowerCase();
  const filter = el('filter').value;
  const matches = survey.photos.filter(
    p =>
      labelFor(p).toLowerCase().includes(query) &&
      (filter === 'all' ||
        (filter === 'video' && p.seconds != null) ||
        (filter === 'gps' && !p.point) ||
        (filter === 'excluded' && p.excluded))
  );
  page = Math.max(0, Math.min(page, Math.ceil(matches.length / 12) - 1));
  el('grid').replaceChildren(...matches.slice(page * 12, page * 12 + 12).map(tile));
  el('included').textContent =
    survey.photos.filter(p => !p.excluded).length + ' of ' + survey.photos.length + ' included';
  el('previous').disabled = page === 0;
  el('next').disabled = (page + 1) * 12 >= matches.length;
  el('pages').textContent = matches.length
    ? 'Page ' + (page + 1) + ' of ' + Math.ceil(matches.length / 12)
    : 'No matching photos';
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
el('search').oninput = el('filter').onchange = () => {
  page = 0;
  gallery();
};
function mapView() {
  viewTicket++;
  activeEditor?.close();
  activeEditor = null;
  el('geo').hidden = true;
  el('flat').hidden = false;
  el('mapTab').setAttribute('aria-pressed', 'true');
  el('cloudTab').setAttribute('aria-pressed', 'false');
  el('cloudTab').disabled = false;
}
function reviewPanel(run) {
  const key = [survey?.id, selected(), run?.started, run?.ended].join('/');
  if (reviewKey === key) {
    for (const box of document.querySelectorAll('#trace input'))
      box.disabled = !!(survey?.busy || uploading);
    return;
  }
  reviewKey = key;
  mapView();
  reference = null;
  el('correct').checked = false;
  el('blendLabel').hidden = el('matched').hidden = true;
  el('comparison').textContent = el('adjusted').textContent = '';
  el('views').hidden = !run?.files?.cloud;
  el('georef').hidden = !run?.info?.bounds;
  if (!run?.info?.bounds) return;
  const [w, s, e, n] = run.info.bounds;
  el('location').textContent =
    'Map center · ' +
    ((s + n) / 2).toFixed(6) +
    ', ' +
    ((w + e) / 2).toFixed(6) +
    ' · ' +
    run.info.ortho.crs;
  const url = endpoint() + '/' + selected();
  const analyze = action => request(url + '/' + action, JSON.stringify({started: run.started}));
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
      el('adjusted').textContent = '';
      const fit = data.fit;
      el('comparison').textContent =
        data.provider +
        ' · ' +
        (fit
          ? fit.inliers +
            ' matches · ' +
            fit.east.toFixed(2) +
            ' m east, ' +
            fit.north.toFixed(2) +
            ' m north · median residual ' +
            fit.residualM.toFixed(2) +
            ' m · scale ratio ' +
            fit.scale.toFixed(4) +
            '. Verify stable features before applying.'
          : 'No reliable match. GPS retained. Slide to compare landmarks.');
      el('matched').hidden = !fit;
      el('blendLabel').hidden = false;
      draw(true);
    } catch (e) {
      if (reviewKey === key) el('comparison').textContent = e.message;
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
      el('adjusted').textContent = 'Aligned copies · ';
      for (const [product, label] of Object.entries({
        alignedmap: 'Map',
        alignedcloud: 'Original cloud',
        alignedsurface: 'Surface',
        placement: 'Model offset JSON'
      })) {
        if (
          (product === 'alignedcloud' && !run.files.cloud) ||
          (product === 'alignedsurface' && !run.files.surface)
        )
          continue;
        const link = document.createElement('a');
        link.href = url + '/' + product;
        link.textContent = label + ' ↓';
        el('adjusted').append(link);
      }
    } catch (e) {
      if (reviewKey === key) el('adjusted').textContent = e.message;
    } finally {
      el('align').disabled = false;
    }
  };
}
el('mapTab').onclick = () => {
  mapView();
  draw(true);
};
el('resetView').onclick = () => (activeEditor ? activeEditor.fit() : draw(true));
el('cloudTab').onclick = async () => {
  if (activeEditor) return;
  const key = reviewKey;
  const ticket = ++viewTicket;
  const url = endpoint() + '/' + selected();
  const run = survey.runs[selected()];
  const analyze = (action, data = {}) =>
    request(url + '/' + action, JSON.stringify({...data, started: run.started}));
  el('cloudTab').disabled = true;
  el('geo').hidden = false;
  el('flat').hidden = true;
  el('globe').hidden = true;
  el('editor').textContent =
    'Checking source views and measuring point spacing. Large surveys can take several minutes…';
  try {
    const meta = await analyze('review');
    const response = await fetch(url + '/points');
    const data = new DataView(await response.arrayBuffer());
    if (ticket !== viewTicket) return;
    if (!response.ok || data.byteLength !== meta.count * 20)
      throw Error('Incomplete cloud preview.');
    const points = Array.from({length: meta.count}, (_, i) => {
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
    el('cloudTab').setAttribute('aria-pressed', 'true');
    activeEditor = editor({
      host: el('editor'),
      canvas: el('globe'),
      points,
      meta,
      key,
      inspect: async (p, panel) => {
        const details = await analyze('pick', {index: p.i});
        if (ticket !== viewTicket) return;
        const gps = details.gps;
        const coords = gps
          ? gps[1].toFixed(7) + ', ' + gps[0].toFixed(7)
          : details.xyz
              .slice(0, 2)
              .map(x => x.toFixed(2))
              .join(', ');
        const grid = document.createElement('div');
        grid.className = 'source-grid';
        const files = new Set(details.files);
        const photos = survey.photos.filter(photo => files.has(photo.file));
        grid.append(...photos.map(tile));
        panel.replaceChildren(
          coords +
            ' · Z ' +
            details.xyz[2].toFixed(2) +
            ' m · ' +
            (photos.length
              ? photos.length + ' recorded views. Uncheck to exclude from the next build.'
              : 'Source unavailable. No unique camera record for this point.'),
          grid
        );
      },
      save: async recipe => {
        const result = await analyze('clean', recipe);
        if (ticket === viewTicket) {
          const link = document.createElement('a');
          link.href = url + '/cleaned';
          link.download = '';
          link.click();
        }
        return result;
      }
    });
  } catch (e) {
    if (ticket === viewTicket) {
      mapView();
      message(e.message);
    }
  } finally {
    if (ticket === viewTicket) el('cloudTab').disabled = false;
  }
};
