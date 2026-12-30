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
const points = () => survey?.photos.filter(photo => photo.point) || [];
const mb = size => `${(size / 1048576).toFixed(1)} MiB`;

/** Read a local survey or submit one bounded request. */
async function request(url, body) {
  const response = await fetch(
    url,
    body === undefined ? {} : {method: 'POST', headers: {'X-Atlas': 'local'}, body}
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
  const key = [survey?.id, selected(), data.length, run?.ended].join('/');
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
      Math.min(...xs),
      Math.min(...ys),
      Math.max(...xs),
      Math.max(...ys)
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
        image &&
          new deck.BitmapLayer({
            id: 'orthophoto',
            image,
            bounds,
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
        getTooltip: ({object}) => object && object.file,
        ...props
      });
    } else viewer.setProps(props);
    el('markers').onchange = () => viewer.setProps({layers: layers()});
  } catch {
    fallback();
  }
}

/** Refresh controls and expose only verified products. */
function render() {
  const mode = selected(),
    run = survey?.runs[mode];
  const running = run?.status === 'running';
  const locked = Boolean(survey && Object.keys(survey.runs).length);
  el('setup').hidden = locked;
  el('title').textContent = survey?.name || 'New survey';
  el('storage').textContent = survey?.free
    ? `${(survey.free / 1073741824).toFixed(1)} GiB free · Local`
    : 'Local processing';
  el('name').disabled = Boolean(survey) || uploading;
  el('height').disabled = Boolean(survey) || uploading;
  for (const id of ['new', 'history', 'import']) el(id).disabled = uploading;
  el('counts').hidden = !survey;
  el('counts').textContent = survey
    ? `${survey.photos.length} photos · ${points().length} with GPS`
    : '';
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
    uploading || !survey || !!survey.errors?.length || busy || run?.status === 'complete';
  el('run').textContent = running
    ? 'Stop processing'
    : busy
      ? 'Processor in use'
      : run?.status === 'complete'
        ? 'Processing complete'
        : run
          ? 'Retry processing'
          : mode === 'quick'
            ? 'Build orthophoto'
            : 'Build full survey';
  const alignment = run?.info?.alignment;
  if (alignment && (alignment.used < survey.photos.length || alignment.components > 1)) {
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
      survey.photos.length +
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
      message();
      el('upload').textContent = '';
      el('name').value = survey?.name || '';
      el('height').value = survey?.height || 32;
      const active = modes.find(m => survey?.runs[m.value]?.status === 'running');
      (active || modes[survey?.runs.full ? 1 : 0]).checked = true;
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
  if (uploading || !files.length) return;
  const photos = [...files].filter(file => /\.jpe?g$/i.test(file.name));
  if (!photos.length) return message('Select the original .jpg or .jpeg files.');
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
      el('upload').textContent = `Reading ${index + 1} of ${photos.length} · ${file.name}`;
      try {
        const result = await request(endpoint() + '/photo', file);
        if (result.duplicate) duplicates++;
      } catch (error) {
        rejected.push(`${file.name} (${error.message})`);
      }
    }
  } catch (error) {
    message(error.message);
  } finally {
    uploading = false;
    el('photos').value = '';
    el('upload').textContent = [
      duplicates && `${duplicates} duplicates skipped`,
      files.length - photos.length && `${files.length - photos.length} non-JPEGs skipped`,
      rejected.length && `${rejected.length} rejected. ${rejected.slice(0, 3).join(' ')}`
    ]
      .filter(Boolean)
      .join(' · ');
    if (survey) await openSurvey(survey.id, false);
    else render();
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
for (const input of document.querySelectorAll('.fields input')) input.oninput = plan;
historyList()
  .then(list =>
    openSurvey(list.find(item => item.id === localStorage.getItem('atlas-id'))?.id || '')
  )
  .catch(error => message(error.message));
