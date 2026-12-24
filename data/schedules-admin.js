/* Calendars + Tour import tabs for vehicles-admin.html.
   Uses the page's helpers: $, esc, status, readCfg, ghRead, ghWrite, failMsg, showTab, discardOk. */
(() => {
  const CAL_FILE = 'data/calendars.json', SCH_FILE = 'data/schedules.json';
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const WD = [1,1,1,1,1,0,0], WE = [0,0,0,0,0,1,1], SA = [0,0,0,0,0,1,0], SU = [0,0,0,0,0,0,1];
  const cal = (name, days, unconfirmed) => ({ name, days: [...days], exceptions: {}, ...(unconfirmed && { unconfirmed: true }) });
  const DEFAULTS = {
    transmixt: { 1: cal('Luni–Vineri', WD), 2: cal('Sâmbătă', SA, true), 3: cal('Duminică', SU), 45: cal('Sâmbătă–Duminică', WE),
      47: cal('Zile de școală', WD), 25: cal('Metropolitan L–V', WD), 28: cal('Metropolitan duminică', SU) },
    'ani-tour': { 8: cal('Luni–Vineri', WD), 9: cal('Sâmbătă–Duminică', WE) }
  };
  let cals = DEFAULTS, sched = {}, pending = null, calDirty = false, loaded = false;

  // ---------- page ----------
  const opOptions = '<option value="transmixt">Transmixt</option><option value="ani-tour">Ani Tour</option>';
  $('.tabs').insertAdjacentHTML('beforeend', '<button type="button" id="tabC" class="tab">Calendars</button><button type="button" id="tabT" class="tab">Tour import</button>');
  $('#aMain').insertAdjacentHTML('afterend', `
  <main id="cMain" hidden style="grid-template-columns:1fr"><section>
    <h2>Calendars</h2><select id="cOp">${opOptions}</select>
    <div class="tablewrap"><table><thead><tr><th>No.</th><th>Name</th>${DAYS.map(d => `<th>${d}</th>`).join('')}<th>Unconfirmed</th><th></th></tr></thead><tbody id="cRows"></tbody></table></div>
    <div class="actions"><button type="button" id="cAdd">Add calendar</button></div>
    <h2 style="margin-top:1.25rem">Exceptions</h2>
    <div class="hint">Holidays and school vacations. Leave "to" empty for a single day.</div>
    <div class="actions" style="flex-wrap:wrap"><select id="xCal"></select><input type="date" id="xFrom" aria-label="From"><input type="date" id="xTo" aria-label="To">
      <select id="xType"><option value="2">does not run</option><option value="1">runs</option></select><button type="button" id="xAdd">Add exception</button></div>
    <div id="xList"></div>
    <div class="actions"><button type="button" class="primary" id="cSave">Commit calendars to GitHub</button></div>
  </section></main>
  <main id="tMain" hidden style="grid-template-columns:1fr"><section>
    <h2>Import tours from CSV</h2>
    <select id="tOp">${opOptions}</select> <input type="file" id="tFile" accept=".csv">
    <div class="hint">Columns: tour_id, route_id, trip_id, dep_time, dir (optional: block)</div>
    <div id="tPreview"></div>
    <div class="actions"><button type="button" class="primary" id="tSave" disabled>Commit tours to GitHub</button></div>
    <h2 style="margin-top:1.25rem">Saved tours</h2><div id="tSaved"></div>
  </section></main>`);

  const baseShowTab = showTab;
  showTab = tab => {
    baseShowTab(tab);
    $('#cMain').hidden = tab !== 'c'; $('#tMain').hidden = tab !== 't';
    $('#tabC').classList.toggle('on', tab === 'c'); $('#tabT').classList.toggle('on', tab === 't');
    if (tab === 'c' || tab === 't') load();
  };
  $('#tabC').onclick = () => { if (discardOk()) showTab('c'); };
  $('#tabT').onclick = () => { if (discardOk()) showTab('t'); };

  // ---------- GitHub ----------
  const cfg = () => { const c = readCfg(); return c.Owner && c.Repo && c.Token ? c : null; };
  async function readJson(path) {
    const c = cfg();
    if (c) { const f = await ghRead(c, path); return f ? JSON.parse(f.text) : null; }
    const r = await fetch(path, { cache: 'no-store' });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`Couldn’t load ${path} (${r.status}).`);
    return r.json();
  }
  async function commit(path, change, message) {
    const c = cfg();
    if (!c) { $('#cfgBtn').click(); throw new Error('Fill in the GitHub settings first.'); }
    const f = await ghRead(c, path);
    const next = change(f ? JSON.parse(f.text) : {});
    const res = await ghWrite(c, path, JSON.stringify(next, null, 1) + '\n', f?.sha, message);
    if (!res.ok) throw new Error(await failMsg('Commit', res));
    return next;
  }
  async function load() {
    if (loaded) return;
    try {
      cals = await readJson(CAL_FILE) || DEFAULTS;
      sched = await readJson(SCH_FILE) || {};
      loaded = true;
      renderCals(); renderSaved(); status('Calendars and tours loaded', 'ok');
    } catch (e) { status(e.message, 'err'); }
  }

  // ---------- calendars ----------
  const opCals = () => cals[$('#cOp').value] ??= {};
  function renderCals() {
    const list = Object.entries(opCals());
    $('#cRows').innerHTML = list.map(([n, c]) => `<tr data-n="${esc(n)}"><td>${esc(n)}</td>
      <td><input type="text" data-f="name" value="${esc(c.name)}"></td>
      ${c.days.map((on, i) => `<td><input type="checkbox" data-f="${i}" aria-label="${DAYS[i]}" ${on ? 'checked' : ''}></td>`).join('')}
      <td><input type="checkbox" data-f="unconfirmed" ${c.unconfirmed ? 'checked' : ''}></td>
      <td><button type="button">Delete</button></td></tr>`).join('');
    $('#xCal').innerHTML = list.map(([n, c]) => `<option value="${esc(n)}">${esc(n)} – ${esc(c.name)}</option>`).join('');
    $('#xList').innerHTML = list.flatMap(([n, c]) => Object.entries(c.exceptions || {}).sort().map(([d, t]) =>
      `<div>${d}: ${esc(n)} ${t === 1 ? 'runs' : 'does not run'} <button type="button" data-n="${esc(n)}" data-d="${d}">Remove</button></div>`)).join('');
  }
  $('#cOp').onchange = renderCals;
  $('#cRows').onchange = e => {
    const c = opCals()[e.target.closest('tr').dataset.n], f = e.target.dataset.f;
    if (f === 'name') c.name = e.target.value;
    else if (f === 'unconfirmed') c.unconfirmed = e.target.checked;
    else c.days[f] = e.target.checked ? 1 : 0;
    calDirty = true; renderCals();
  };
  $('#cRows').onclick = e => {
    if (e.target.tagName !== 'BUTTON') return;
    const n = e.target.closest('tr').dataset.n;
    if (confirm(`Delete calendar ${n}?`)) { delete opCals()[n]; calDirty = true; renderCals(); }
  };
  $('#cAdd').onclick = () => {
    const n = prompt('Calendar number (the part before the "." in the trip ID)')?.trim();
    if (!n || !/^\d+$/.test(n) || opCals()[n]) return;
    opCals()[n] = cal('New calendar', [0,0,0,0,0,0,0]); calDirty = true; renderCals();
  };
  $('#xAdd').onclick = () => {
    const c = opCals()[$('#xCal').value], from = $('#xFrom').value, to = $('#xTo').value || from;
    if (!c || !from || to < from) return status('Pick a calendar and a valid date range.', 'err');
    for (let t = Date.parse(from); t <= Date.parse(to); t += 86400000)
      (c.exceptions ??= {})[new Date(t).toISOString().slice(0, 10)] = +$('#xType').value;
    calDirty = true; renderCals();
  };
  $('#xList').onclick = e => {
    const { n, d } = e.target.dataset;
    if (d) { delete opCals()[n].exceptions[d]; calDirty = true; renderCals(); }
  };
  $('#cSave').onclick = async () => {
    if (!loaded) return status('Calendars haven’t loaded yet.', 'err');
    try { await commit(CAL_FILE, () => cals, 'Update calendars'); calDirty = false; status('Calendars committed', 'ok'); }
    catch (e) { status(e.message, 'err'); }
  };

  // ---------- CSV import ----------
  function parseCsv(text) {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const head = lines.findIndex(l => l.includes('trip_id'));
    if (head < 0) throw new Error('No header row with trip_id found.');
    const sep = lines[head].includes(';') ? ';' : ',';
    const split = l => l.split(new RegExp(`${sep}(?=(?:[^"]*"[^"]*")*[^"]*$)`)).map(v => v.trim().replace(/^"|"$/g, '').replace(/""/g, '"'));
    const names = split(lines[head]);
    const missing = ['tour_id', 'route_id', 'trip_id', 'dep_time', 'dir'].filter(n => !names.includes(n));
    if (missing.length) throw new Error(`Missing columns: ${missing.join(', ')}`);
    return lines.map((l, i) => [l, i + 1]).slice(head + 1)
      .map(([l, line]) => ({ line, ...Object.fromEntries(split(l).map((v, i) => [names[i], v])) }))
      .filter(r => r.tour_id || r.trip_id);
  }
  const mins = t => +t.split(':')[0] * 60 + +t.split(':')[1];

  function check(rows, op) {
    const errors = [], warnings = [], seen = new Map(), last = new Map();
    for (const r of rows) {
      const where = `Line ${r.line} (tour ${r.tour_id}, ${r.dep_time})`;
      if (!r.tour_id || !r.route_id || !r.dir || !/^\d+\.\d+$/.test(r.trip_id) || !/^([01]?\d|2\d):[0-5]\d$/.test(r.dep_time)) {
        errors.push(`${where}: empty or badly formatted value`); continue;
      }
      r.dep_time = r.dep_time.padStart(5, '0');
      r.calendar = r.trip_id.split('.')[0];
      if (seen.has(r.trip_id)) errors.push(`${where}: trip ${r.trip_id} is already used on line ${seen.get(r.trip_id)}`);
      seen.set(r.trip_id, r.line);
      if (!cals[op]?.[r.calendar]) warnings.push(`${where}: calendar ${r.calendar} is not defined`);
      const key = `${r.route_id}|${r.calendar}|${r.tour_id}`, p = last.get(key);
      if (p) {
        const gap = mins(r.dep_time) - mins(p.dep_time);
        if (gap < 20) warnings.push(`${where}: only ${gap} min after the previous trip`);
        if (r.dir === p.dir) warnings.push(`${where}: same direction twice in a row`);
      }
      last.set(key, r);
    }
    return { errors, warnings };
  }

  async function preview() {
    const file = $('#tFile').files[0];
    pending = null; $('#tSave').disabled = true; $('#tPreview').innerHTML = '';
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      let text = new TextDecoder().decode(buf);
      if (text.includes('\uFFFD')) text = new TextDecoder('windows-1250').decode(buf);
      await load();
      const op = $('#tOp').value, rows = parseCsv(text), { errors, warnings } = check(rows, op);
      const dirs = [...new Set(rows.map(r => `${r.route_id}|${r.dir}`))];
      const list = (title, a) => a.length ? `<p><strong>${title}</strong></p><ul>${a.map(m => `<li>${esc(m)}</li>`).join('')}</ul>` : '';
      $('#tPreview').innerHTML = `<p>${rows.length} trips, ${new Set(rows.map(r => `${r.route_id}|${r.tour_id}`)).size} tours.</p>
        ${list('Fix these before committing', errors)}${list('Check these', warnings)}
        <p><strong>Timetable columns</strong></p>` + dirs.map((k, i) => {
          const [route, dir] = k.split('|'), old = sched[op]?.[route]?.dirs?.[dir];
          const col = old?.col ?? dirs.slice(0, i).filter(x => x.startsWith(route + '|')).length % 2;
          return `<div data-route="${esc(route)}" data-dir="${esc(dir)}">route_id ${esc(route)}: ${esc(dir)}
            <select><option value="0">Column 1</option><option value="1" ${col ? 'selected' : ''}>Column 2</option></select>
            <label><input type="checkbox" ${old?.short ? 'checked' : ''}> short variant (*)</label></div>`;
        }).join('');
      if (!errors.length && rows.length) { pending = { op, rows }; $('#tSave').disabled = false; }
    } catch (e) { status(e.message, 'err'); }
  }
  $('#tFile').onchange = $('#tOp').onchange = preview;

  $('#tSave').onclick = async () => {
    if (!pending) return;
    const { op, rows } = pending;
    const dirs = [...document.querySelectorAll('#tPreview [data-dir]')].map(el =>
      ({ ...el.dataset, col: +el.querySelector('select').value, short: el.querySelector('input').checked }));
    $('#tSave').disabled = true;
    try {
      sched = await commit(SCH_FILE, all => {
        const routes = all[op] ??= {};
        // Replace only the route + calendar pairs present in this CSV
        for (const r of rows) (routes[r.route_id] ??= { dirs: {}, calendars: {} }).calendars[r.calendar] = {};
        for (const r of rows)
          (routes[r.route_id].calendars[r.calendar][r.tour_id] ??= []).push(
            { trip: r.trip_id, time: r.dep_time, dir: r.dir, ...(r.block && { block: r.block }) });
        for (const d of dirs) routes[d.route].dirs[d.dir] = { col: d.col, short: d.short };
        return all;
      }, `Import tours (${op})`);
      renderSaved(); status('Tours committed', 'ok');
    } catch (e) { status(e.message, 'err'); $('#tSave').disabled = false; }
  };

  function renderSaved() {
    $('#tSaved').innerHTML = Object.entries(sched).flatMap(([op, routes]) => Object.entries(routes).flatMap(([route, r]) =>
      Object.entries(r.calendars).map(([c, tours]) =>
        `<div>${esc(op)}, route_id ${esc(route)}, calendar ${esc(c)}: tours ${esc(Object.keys(tours).join(', '))}
         <button type="button" data-op="${esc(op)}" data-route="${esc(route)}" data-cal="${esc(c)}">Delete</button></div>`))).join('') || '<div class="hint">Nothing imported yet.</div>';
  }
  $('#tSaved').onclick = async e => {
    const { op, route, cal: c } = e.target.dataset;
    if (!c || !confirm(`Delete the tours for route_id ${route}, calendar ${c}?`)) return;
    try {
      sched = await commit(SCH_FILE, all => { delete all[op]?.[route]?.calendars[c]; return all; }, 'Delete tours');
      renderSaved(); status('Deleted', 'ok');
    } catch (err) { status(err.message, 'err'); }
  };

  window.addEventListener('beforeunload', e => { if (calDirty) { e.preventDefault(); e.returnValue = ''; } });
})();
