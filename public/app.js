/**
 * EcoSync researcher app.
 * Every change is saved to the device FIRST (IndexedDB) and queued in the outbox,
 * so the app works the same with or without internet. A background sync loop
 * uploads photos, pushes the outbox and pulls other researchers' changes whenever
 * the server can be reached.
 */
(function () {
  'use strict';
  const M = self.EcoMerge;
  const DB = self.LocalDB;
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const S = {
    session: null, // {token, user}
    device: null,
    cursor: 0,
    hlc: null,
    online: false,
    syncing: false,
    lastSync: null,
    raw: [],
    views: [],
    pendingIds: new Set(),
    pendingCount: 0,
    region: 'all',
    mine: 'all',
    notices: [],
    editing: null, // editor state
  };

  // ------------------------------------------------------------------ utils
  function toast(msg, cls = '') {
    const d = document.createElement('div');
    d.className = 'toast ' + cls;
    d.textContent = msg;
    $('#toasts').appendChild(d);
    setTimeout(() => d.remove(), 4200);
  }
  const fmtDate = (ms) => (ms ? new Date(ms).toLocaleString() : '-');
  const fmtBytes = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');
  const nameOf = (u) => ({ ali: 'Ali', sara: 'Sara', hamza: 'Hamza', admin: 'Admin' })[u] || u;

  async function api(path, body, { method = 'POST', timeout = 10000, raw = false, headers = {} } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const res = await fetch(path, {
        method,
        signal: ctl.signal,
        headers: { ...(raw ? {} : { 'content-type': 'application/json' }), ...(S.session ? { authorization: 'Bearer ' + S.session.token } : {}), ...headers },
        body: raw ? body : body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (res.status === 401) throw Object.assign(new Error('session expired'), { status: 401 });
      return res;
    } finally {
      clearTimeout(t);
    }
  }

  // ------------------------------------------------------------- startup
  async function init() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    await DB.open();
    S.device = (await DB.getMeta('device')) || M.uid('dev');
    await DB.setMeta('device', S.device);
    S.session = (await DB.getMeta('session')) || null;
    S.cursor = (await DB.getMeta('cursor')) || 0;
    S.lastSync = (await DB.getMeta('lastSync')) || null;
    S.notices = (await DB.getMeta('notices')) || [];
    S.hlc = new M.HLC(S.device, await DB.getMeta('hlc'));
    bindUI();
    if (S.session) await showApp();
    else showLogin();
    window.addEventListener('online', () => sync('online event'));
    window.addEventListener('offline', () => setOnline(false));
    setInterval(() => sync('timer'), 10000);
  }

  function showLogin() {
    $('#appView').classList.add('hidden');
    $('#loginView').classList.remove('hidden');
  }

  async function showApp() {
    $('#loginView').classList.add('hidden');
    $('#appView').classList.remove('hidden');
    $('#who').textContent = S.session.user.name;
    await refresh();
    sync('start');
  }

  // --------------------------------------------------------------- login
  async function login(e) {
    e.preventDefault();
    const err = $('#loginErr');
    err.classList.add('hidden');
    try {
      const res = await api('/api/login', { username: $('#lu').value, password: $('#lp').value });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'login failed');
      if (data.user.role === 'admin') {
        err.textContent = 'Admins use the admin dashboard at /admin';
        err.classList.remove('hidden');
        return;
      }
      const prev = await DB.getMeta('owner');
      if (prev && prev !== data.user.username) {
        // a different person on this device: start with a clean local copy
        await DB.clearAll();
        await DB.setMeta('device', S.device);
        S.cursor = 0;
        S.notices = [];
      }
      S.session = data;
      await DB.setMeta('session', data);
      await DB.setMeta('owner', data.user.username);
      await showApp();
    } catch (ex) {
      err.textContent = ex.name === 'AbortError' || ex instanceof TypeError ? 'You need internet for the FIRST login on this device.' : ex.message;
      err.classList.remove('hidden');
    }
  }

  async function logout() {
    const n = await DB.outboxCount();
    if (n && !confirm(`${n} change(s) are not uploaded yet. Logging out will keep them on this device until you log in again. Continue?`)) return;
    S.session = null;
    await DB.setMeta('session', null);
    showLogin();
  }

  // ------------------------------------------------------------ local ops
  function op(recordId, kind, extra) {
    return { opId: M.uid('o'), recordId, kind, ts: S.hlc.now(), by: S.session.user.username, ...extra };
  }

  async function commit(ops) {
    if (!ops.length) return;
    await DB.applyOps(ops, { queue: true, apply: M.applyOp });
    await DB.setMeta('hlc', S.hlc.state());
    await refresh();
    setTimeout(() => sync('local change'), 600);
  }

  // ---------------------------------------------------------------- sync
  function setOnline(on) {
    S.online = on;
    const n = $('#net');
    n.className = 'pill ' + (S.syncing ? 'sync' : on ? 'on' : 'off');
    n.textContent = S.syncing ? 'SYNCING' : on ? 'ONLINE' : 'OFFLINE';
  }

  async function uploadMedia() {
    const pending = (await DB.allMedia()).filter((m) => !m.uploaded);
    for (const m of pending) {
      const res = await api('/api/media/' + m.hash, m.blob, { method: 'PUT', raw: true, headers: { 'content-type': m.type || 'image/jpeg' }, timeout: 60000 });
      if (res.ok) await DB.putMedia({ ...m, uploaded: true });
      else toast(`Photo upload refused: ${(await res.json()).error}`, 'bad');
    }
  }

  async function sync(reason) {
    if (!S.session || S.syncing) return;
    if (navigator.onLine === false) return setOnline(false);
    S.syncing = true;
    setOnline(S.online);
    const me = S.session.user.username;
    try {
      await uploadMedia();
      for (let round = 0; round < 50; round++) {
        const out = await DB.outbox(500);
        const res = await api('/api/sync', { device: S.device, cursor: S.cursor, ops: out.map((x) => x.op) }, { timeout: 30000 });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'sync failed');
        const done = data.applied.concat(data.rejected.map((r) => r.opId).filter(Boolean));
        if (done.length) await DB.removeFromOutbox(done);
        for (const r of data.rejected) toast(`A change was rejected by the server: ${r.reason}`, 'bad');
        if (data.ops.length) {
          const results = await DB.applyOps(data.ops, {
            apply: (rec, o) => {
              S.hlc.receive(o.ts);
              return M.applyOp(rec, o);
            },
          });
          for (const r of results) {
            // notify only for a true conflict: the other edit was made without seeing my value
            if (r.overwritten && r.overwritten.by === me && r.op.by !== me && (r.op.base || '') < r.overwritten.ts) {
              addNotice(`${nameOf(r.op.by)}'s newer edit replaced your value of "${r.op.field}" (${JSON.stringify(r.overwritten.v)} -> ${JSON.stringify(r.op.value)}). The admin can restore yours.`);
            }
          }
        }
        if (data.missingMedia && data.missingMedia.length) {
          for (const h of data.missingMedia) {
            const m = await DB.getMedia(h);
            if (m) await DB.putMedia({ ...m, uploaded: false });
          }
          await uploadMedia();
        }
        S.cursor = data.cursor;
        await DB.setMeta('cursor', S.cursor);
        await DB.setMeta('hlc', S.hlc.state());
        if (!data.more && out.length < 500) break;
      }
      S.lastSync = Date.now();
      await DB.setMeta('lastSync', S.lastSync);
      S.syncing = false;
      setOnline(true);
    } catch (e) {
      S.syncing = false;
      if (e.status === 401) {
        toast('Your session expired. Please log in again (your local data is kept).', 'warn');
        S.session = null;
        await DB.setMeta('session', null);
        showLogin();
        return;
      }
      setOnline(false);
    }
    await refresh();
  }

  async function addNotice(text) {
    S.notices.unshift({ text, at: Date.now() });
    S.notices = S.notices.slice(0, 8);
    await DB.setMeta('notices', S.notices);
    toast(text, 'warn');
  }

  // ------------------------------------------------------------ photos
  const urlCache = new Map();
  async function photoURL(hash) {
    if (urlCache.has(hash)) return urlCache.get(hash);
    let m = await DB.getMedia(hash);
    if (!m && S.session) {
      try {
        const res = await api('/api/media/' + hash, undefined, { method: 'GET', timeout: 20000 });
        if (res.ok) {
          const blob = await res.blob();
          m = { hash, blob, type: blob.type, size: blob.size, uploaded: true };
          await DB.putMedia(m); // now available offline too
        }
      } catch {
        /* offline: show placeholder */
      }
    }
    if (!m) return null;
    const u = URL.createObjectURL(m.blob);
    urlCache.set(hash, u);
    return u;
  }
  function fillThumbs(root) {
    root.querySelectorAll('img[data-hash]').forEach(async (img) => {
      const u = await photoURL(img.dataset.hash);
      if (u) img.src = u;
      else img.alt = 'not downloaded yet';
    });
  }

  async function processPhoto(file) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.8));
    const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
    const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    if (!(await DB.getMedia(hash))) await DB.putMedia({ hash, blob, type: 'image/jpeg', size: blob.size, uploaded: false, name: file.name });
    return { hash, name: (file.name || 'photo.jpg').slice(0, 120), size: blob.size };
  }

  // ------------------------------------------------------------- render
  async function refresh() {
    S.raw = await DB.allRecords();
    S.views = S.raw.filter((r) => r.createdAt).map(M.view).filter((v) => !v.deleted);
    const out = await DB.outbox(100000);
    S.pendingIds = new Set(out.map((x) => x.op.recordId));
    S.pendingCount = out.length;
    render();
  }

  function bars(data, color) {
    const entries = Object.entries(data);
    const max = Math.max(1, ...entries.map((e) => e[1]));
    const w = 320;
    const rowH = 26;
    const h = entries.length * rowH + 6;
    let s = `<svg viewBox="0 0 ${w} ${h}" width="100%" style="max-width:460px" role="img">`;
    entries.forEach(([k, v], i) => {
      const bw = Math.round((v / max) * (w - 130));
      const c = typeof color === 'function' ? color(k) : color;
      s += `<text x="0" y="${i * rowH + 17}" font-size="12.5" fill="#5f7068">${esc(k)}</text><rect x="92" y="${i * rowH + 5}" width="${Math.max(bw, 2)}" height="16" rx="4" fill="${c}"/><text x="${98 + bw}" y="${i * rowH + 17}" font-size="12.5" font-weight="700" fill="#18261f">${v}</text>`;
    });
    return s + '</svg>';
  }

  async function render() {
    if (!S.session) return;
    const me = S.session.user.username;
    const mine = S.views.filter((v) => v.createdBy === me);
    const media = await DB.allMedia();
    const est = navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate().catch(() => null) : null;
    const myObs = S.views.reduce((s, v) => s + v.observations.filter((o) => o.by === me).length, 0);
    const kpi = (n, l, cls = '') => `<div class="card kpi ${cls}"><div class="n">${n}</div><div class="l">${l}</div></div>`;
    $('#kpis').innerHTML =
      kpi(mine.length, 'My records') +
      kpi(S.views.length, 'Team records (all regions)') +
      kpi(S.pendingCount, 'Changes waiting to sync', S.pendingCount ? 'warn' : '') +
      kpi(media.length, 'Photos stored on device') +
      kpi(myObs, 'My observations') +
      kpi(est ? fmtBytes(est.usage || 0) : '-', 'Offline storage used');
    const byType = { soil: 0, water: 0, wildlife: 0 };
    mine.forEach((v) => byType[v.type]++);
    $('#chartType').innerHTML = bars(byType, (k) => ({ soil: '#8d6e3f', water: '#2f7fc1', wildlife: '#3f9b5b' })[k]);
    const days = {};
    for (let i = 6; i >= 0; i--) days[new Date(Date.now() - i * 864e5).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })] = 0;
    for (const v of mine) {
      const k = new Date(v.createdAt).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
      if (k in days) days[k]++;
    }
    $('#chartDays').innerHTML = bars(days, '#1f7a4d');
    $('#lastSync').textContent = S.lastSync ? 'Last synced ' + fmtDate(S.lastSync) : 'Never synced';
    const pp = $('#pendingPill');
    pp.classList.toggle('hidden', !S.pendingCount);
    pp.textContent = S.pendingCount + ' PENDING';
    $('#notices').innerHTML = S.notices.length ? '<h2>Sync notices</h2>' + S.notices.map((n) => `<div class="notice">${esc(n.text)} <span class="muted">(${fmtDate(n.at)})</span></div>`).join('') : '';

    // region tabs
    const counts = { all: S.views.length };
    for (const r of M.REGIONS) counts[r] = S.views.filter((v) => v.region === r).length;
    $('#regionTabs').innerHTML = ['all', ...M.REGIONS].map((r) => `<button class="${S.region === r ? 'act' : ''}" data-region="${r}">${r === 'all' ? 'All regions' : M.REGION_NAMES[r]} (${counts[r]})</button>`).join('');

    let list = S.views.filter((v) => (S.region === 'all' || v.region === S.region) && (S.mine === 'all' || v.createdBy === me));
    list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    $('#recList').innerHTML = list
      .map((v) => {
        const vals = [];
        if (v.ph !== null) vals.push(`pH <b>${v.ph}</b>`);
        if (v.temp !== null) vals.push(`<b>${v.temp}</b>&deg;C`);
        if (v.moisture !== null) vals.push(`moisture <b>${v.moisture}%</b>`);
        if (v.turbidity !== null) vals.push(`turbidity <b>${v.turbidity}</b> NTU`);
        if (v.species) vals.push(`<b>${esc(v.species)}</b>${v.count !== null ? ' x' + v.count : ''}`);
        if (v.lat !== null) vals.push(`&#128205; ${v.lat.toFixed(4)}, ${v.lng.toFixed(4)}`);
        if (v.track.length) vals.push(`track ${v.track.length} pts`);
        return `<div class="card rec" data-id="${v.id}">
          ${S.pendingIds.has(v.id) ? '<span class="pending">NOT SYNCED</span>' : ''}
          <span class="badge b-${v.type}">${v.type}</span> <span class="muted">${esc(M.REGION_NAMES[v.region])}</span>
          <div class="site">${esc(v.site || '(no site name)')}</div>
          <div class="muted">by ${v.editors.map(nameOf).join(', ')} &middot; updated ${fmtDate(v.updatedAt)}</div>
          <div class="vals">${vals.map((x) => `<span>${x}</span>`).join('')}</div>
          ${v.photos.length ? `<div class="thumbs">${v.photos.slice(0, 5).map((p) => `<img data-hash="${p.hash}" alt="">`).join('')}</div>` : ''}
          ${v.observations.length ? `<div class="muted" style="margin-top:6px">${v.observations.length} observation(s)</div>` : ''}
        </div>`;
      })
      .join('');
    $('#emptyMsg').textContent = list.length ? '' : 'No records here yet. Tap "+ New record" - it works offline too.';
    fillThumbs($('#recList'));
    setOnline(S.online);
  }

  // -------------------------------------------------------------- editor
  const FIELD_INPUTS = { site: '#fSite', ph: '#fPh', temp: '#fTemp', moisture: '#fMoist', turbidity: '#fTurb', species: '#fSpecies', count: '#fCount', notes: '#fNotes' };
  const NUMERIC = ['ph', 'temp', 'moisture', 'turbidity'];

  function showTypeFields() {
    const t = $('#fType').value;
    document.querySelectorAll('#recForm [class*="t-"]').forEach((el) => el.classList.toggle('hidden', !el.classList.contains('t-' + t)));
  }

  function openEditor(id) {
    const raw = id ? S.raw.find((r) => r.id === id) : null;
    const v = raw ? M.view(raw) : null;
    S.editing = {
      id: id || M.uid('r'),
      isNew: !raw,
      raw,
      lat: v ? v.lat : null,
      lng: v ? v.lng : null,
      accuracy: v ? v.accuracy : null,
      track: v ? v.track.slice() : [],
      trackChanged: false,
      locChanged: false,
      photosAdd: [],
      photosRemove: new Set(),
      obs: [],
      watch: null,
    };
    $('#mTitle').textContent = raw ? 'Edit record' : 'New record';
    $('#fRegion').innerHTML = M.REGIONS.map((r) => `<option value="${r}">${M.REGION_NAMES[r]}</option>`).join('');
    $('#fType').value = v ? v.type : 'water';
    $('#fRegion').value = v ? v.region : S.region !== 'all' ? S.region : M.REGIONS[0];
    $('#fType').disabled = $('#fRegion').disabled = !!raw;
    for (const [f, sel] of Object.entries(FIELD_INPUTS)) $(sel).value = v && v[f] !== null && v[f] !== undefined ? v[f] : '';
    $('#delBtn').classList.toggle('hidden', !raw);
    $('#obsIn').value = '';
    $('#mMeta').textContent = raw ? `Created by ${nameOf(v.createdBy)} on ${fmtDate(v.createdAt)} · record id ${v.id.slice(0, 10)}` : 'Saved on this device first, synced automatically when online.';
    showTypeFields();
    renderEditorExtras();
    $('#modal').classList.remove('hidden');
  }

  function renderEditorExtras() {
    const E = S.editing;
    const v = E.raw ? M.view(E.raw) : { photos: [], observations: [] };
    $('#gpsTxt').textContent = E.lat !== null ? `${E.lat.toFixed(5)}, ${E.lng.toFixed(5)}${E.accuracy ? ` (±${Math.round(E.accuracy)} m)` : ''}` : 'No location yet';
    $('#trackTxt').textContent = `${E.track.length} points${E.watch !== null ? ' - recording...' : ''}`;
    $('#trackBtn').textContent = E.watch !== null ? 'Stop track' : 'Start track';
    const photos = v.photos.filter((p) => !E.photosRemove.has(p.hash)).concat(E.photosAdd);
    $('#mPhotos').innerHTML = photos.map((p) => `<div class="ph"><img data-hash="${p.hash}" alt=""><button type="button" data-rm="${p.hash}">x</button></div>`).join('') || '<span class="muted">No photos</span>';
    fillThumbs($('#mPhotos'));
    $('#mObs').innerHTML = v.observations.map((o) => `<div class="obs"><b>${esc(nameOf(o.by))}</b>: ${esc(o.text)} <span class="muted">${fmtDate(o.at)}</span></div>`).join('') + E.obs.map((o) => `<div class="obs"><b>You (unsaved)</b>: ${esc(o)}</div>`).join('');
  }

  function closeEditor() {
    const E = S.editing;
    if (E && E.watch !== null) navigator.geolocation.clearWatch(E.watch);
    S.editing = null;
    $('#modal').classList.add('hidden');
  }

  async function saveEditor(e) {
    e.preventDefault();
    const E = S.editing;
    const ops = [];
    const cur = E.raw ? E.raw.fields : {};
    if (E.isNew) ops.push(op(E.id, 'create', { type: $('#fType').value, region: $('#fRegion').value }));
    const type = $('#fType').value;
    const setIf = (field, value) => {
      const old = cur[field] ? cur[field].v : field === 'site' || field === 'species' || field === 'notes' ? '' : null;
      if (JSON.stringify(old) === JSON.stringify(value)) return true;
      if (!M.FIELD_RULES[field](value)) {
        toast(`Invalid value for ${field}`, 'bad');
        return false;
      }
      ops.push(op(E.id, 'set', { field, value, base: cur[field] ? cur[field].ts : null }));
      return true;
    };
    const visible = (f) => !$(FIELD_INPUTS[f]).closest('[class*="t-"]') || $(FIELD_INPUTS[f]).closest('[class*="t-"]').classList.contains('t-' + type);
    for (const f of Object.keys(FIELD_INPUTS)) {
      if (!visible(f)) continue;
      const raw = $(FIELD_INPUTS[f]).value.trim();
      let val;
      if (NUMERIC.includes(f)) val = raw === '' ? null : Number(raw);
      else if (f === 'count') val = raw === '' ? null : parseInt(raw, 10);
      else val = raw;
      if (!setIf(f, val)) return;
    }
    if (E.locChanged) {
      setIf('lat', E.lat);
      setIf('lng', E.lng);
      setIf('accuracy', E.accuracy === null ? null : Math.round(E.accuracy * 10) / 10);
    }
    if (E.trackChanged) setIf('track', E.track);
    for (const p of E.photosAdd) ops.push(op(E.id, 'photo', { hash: p.hash, present: true, name: p.name, size: p.size }));
    for (const h of E.photosRemove) ops.push(op(E.id, 'photo', { hash: h, present: false }));
    for (const t of E.obs) ops.push(op(E.id, 'obs', { obsId: M.uid('ob'), text: t }));
    closeEditor();
    if (!ops.length) return toast('Nothing changed');
    await commit(ops);
    toast(S.online ? 'Saved - syncing...' : 'Saved on this device (offline). It will sync automatically.');
  }

  // ------------------------------------------------------------- GPS
  function demoPoint(region) {
    const [la, ln] = M.REGION_CENTER[region];
    return { lat: la + (Math.random() - 0.5) * 0.1, lng: ln + (Math.random() - 0.5) * 0.1 };
  }

  function captureGPS() {
    const E = S.editing;
    if (!navigator.geolocation) return toast('This device has no GPS. Use demo GPS.', 'warn');
    $('#gpsTxt').textContent = 'Getting GPS fix...';
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        E.lat = pos.coords.latitude;
        E.lng = pos.coords.longitude;
        E.accuracy = pos.coords.accuracy;
        E.locChanged = true;
        renderEditorExtras();
      },
      (err) => {
        toast('GPS not available here (' + err.message + '). Use "Use demo GPS" on a laptop.', 'warn');
        renderEditorExtras();
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 },
    );
  }

  function toggleTrack() {
    const E = S.editing;
    if (E.watch !== null) {
      navigator.geolocation.clearWatch(E.watch);
      E.watch = null;
      return renderEditorExtras();
    }
    if (!navigator.geolocation) return toast('No GPS on this device. Use "Simulate walk".', 'warn');
    E.track = [];
    E.trackChanged = true;
    E.watch = navigator.geolocation.watchPosition(
      (pos) => {
        E.track.push({ lat: pos.coords.latitude, lng: pos.coords.longitude, t: Date.now() });
        renderEditorExtras();
      },
      (err) => toast('GPS: ' + err.message, 'warn'),
      { enableHighAccuracy: true },
    );
    renderEditorExtras();
  }

  function simulateWalk() {
    const E = S.editing;
    let p = E.lat !== null ? { lat: E.lat, lng: E.lng } : demoPoint($('#fRegion').value);
    const t0 = Date.now() - 25 * 30000;
    E.track = [];
    for (let i = 0; i < 25; i++) {
      p = { lat: p.lat + (Math.random() - 0.4) * 0.0008, lng: p.lng + (Math.random() - 0.4) * 0.0008 };
      E.track.push({ lat: +p.lat.toFixed(6), lng: +p.lng.toFixed(6), t: t0 + i * 30000 });
    }
    E.trackChanged = true;
    renderEditorExtras();
  }

  // ------------------------------------------------------------- binding
  function bindUI() {
    $('#loginForm').addEventListener('submit', login);
    $('#logoutBtn').addEventListener('click', logout);
    $('#syncBtn').addEventListener('click', () => sync('button'));
    $('#newBtn').addEventListener('click', () => openEditor(null));
    $('#mClose').addEventListener('click', closeEditor);
    $('#recForm').addEventListener('submit', saveEditor);
    $('#fType').addEventListener('change', showTypeFields);
    $('#mineFilter').addEventListener('change', (e) => {
      S.mine = e.target.value;
      render();
    });
    $('#regionTabs').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-region]');
      if (!b) return;
      S.region = b.dataset.region;
      render();
    });
    $('#recList').addEventListener('click', (e) => {
      const c = e.target.closest('.rec');
      if (c) openEditor(c.dataset.id);
    });
    $('#gpsBtn').addEventListener('click', captureGPS);
    $('#gpsDemo').addEventListener('click', () => {
      const E = S.editing;
      Object.assign(E, demoPoint($('#fRegion').value), { accuracy: 8, locChanged: true });
      renderEditorExtras();
    });
    $('#trackBtn').addEventListener('click', toggleTrack);
    $('#trackDemo').addEventListener('click', simulateWalk);
    $('#photoIn').addEventListener('change', async (e) => {
      const files = Array.from(e.target.files || []);
      e.target.value = '';
      for (const f of files) {
        try {
          const p = await processPhoto(f);
          if (!S.editing.photosAdd.some((x) => x.hash === p.hash)) S.editing.photosAdd.push(p);
        } catch {
          toast('Could not read that image', 'bad');
        }
      }
      renderEditorExtras();
    });
    $('#mPhotos').addEventListener('click', (e) => {
      const h = e.target.dataset && e.target.dataset.rm;
      if (!h) return;
      const E = S.editing;
      const i = E.photosAdd.findIndex((p) => p.hash === h);
      if (i >= 0) E.photosAdd.splice(i, 1);
      else E.photosRemove.add(h);
      renderEditorExtras();
    });
    $('#obsAdd').addEventListener('click', () => {
      const t = $('#obsIn').value.trim();
      if (!t) return;
      S.editing.obs.push(t.slice(0, 1000));
      $('#obsIn').value = '';
      renderEditorExtras();
    });
    $('#delBtn').addEventListener('click', async () => {
      if (!confirm('Delete this record for everyone?')) return;
      const E = S.editing;
      const ops = [op(E.id, 'set', { field: 'deleted', value: true, base: E.raw.fields.deleted ? E.raw.fields.deleted.ts : null })];
      closeEditor();
      await commit(ops);
    });
  }

  window.__eco = { sync, state: () => S, refresh };
  init().catch((e) => {
    document.body.innerHTML = '<p style="padding:20px">This browser cannot run EcoSync offline storage: ' + esc(e.message) + '</p>';
  });
})();
