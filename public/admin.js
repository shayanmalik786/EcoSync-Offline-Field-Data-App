/** EcoSync admin dashboard: live analytics, conflict review, devices, all records. */
(function () {
  'use strict';
  const M = self.EcoMerge;
  const $ = (s) => document.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const TYPE_COLOR = { soil: '#8d6e3f', water: '#2f7fc1', wildlife: '#3f9b5b' };
  const fmt = (ms) => (ms ? new Date(ms).toLocaleString() : '-');
  const fmtBytes = (b) => (b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');
  let token = sessionStorage.getItem('ecoAdmin');
  let stats = null;
  let records = [];

  function toast(msg, cls = '') {
    const d = document.createElement('div');
    d.className = 'toast ' + cls;
    d.textContent = msg;
    $('#toasts').appendChild(d);
    setTimeout(() => d.remove(), 3500);
  }

  async function api(path, body) {
    const res = await fetch(path, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 401 || res.status === 403) {
      sessionStorage.removeItem('ecoAdmin');
      token = null;
      show();
      throw new Error('login required');
    }
    return res.json();
  }

  function show() {
    $('#loginView').classList.toggle('hidden', !!token);
    $('#appView').classList.toggle('hidden', !token);
    if (token) load();
  }

  $('#loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const res = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: $('#lu').value, password: $('#lp').value }) });
    const d = await res.json();
    if (!res.ok || d.user.role !== 'admin') {
      $('#loginErr').textContent = res.ok ? 'This account is not an admin.' : d.error;
      $('#loginErr').classList.remove('hidden');
      return;
    }
    token = d.token;
    sessionStorage.setItem('ecoAdmin', token);
    show();
  });
  $('#logoutBtn').addEventListener('click', () => {
    sessionStorage.removeItem('ecoAdmin');
    token = null;
    show();
  });

  // ------------------------------------------------------------ charts
  function columnChart(data, color, h = 190) {
    const keys = Object.keys(data);
    const max = Math.max(1, ...Object.values(data));
    const W = 620;
    const pad = 28;
    const bw = (W - pad) / keys.length;
    let s = `<svg class="chart" viewBox="0 0 ${W} ${h + 34}" role="img">`;
    for (let i = 0; i <= 4; i++) {
      const y = 8 + (h - (h * i) / 4);
      s += `<line x1="${pad}" x2="${W}" y1="${y}" y2="${y}" stroke="#e6ece8"/><text x="${pad - 6}" y="${y + 4}" font-size="11" text-anchor="end" fill="#5f7068">${Math.round((max * i) / 4)}</text>`;
    }
    keys.forEach((k, i) => {
      const v = data[k];
      const bh = (v / max) * h;
      const x = pad + i * bw + bw * 0.18;
      s += `<rect x="${x}" y="${8 + h - bh}" width="${bw * 0.64}" height="${Math.max(bh, 0)}" rx="3" fill="${color}"><title>${esc(k)}: ${v}</title></rect>`;
      if (v) s += `<text x="${x + bw * 0.32}" y="${4 + h - bh}" font-size="11" text-anchor="middle" font-weight="700" fill="#18261f">${v}</text>`;
      if (keys.length <= 14) s += `<text x="${x + bw * 0.32}" y="${h + 26}" font-size="10.5" text-anchor="middle" fill="#5f7068">${esc(k.slice(5))}</text>`;
    });
    return s + '</svg>';
  }

  function hbars(data, colorFn) {
    const e = Object.entries(data).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...e.map((x) => x[1]));
    const W = 340;
    let s = `<svg class="chart" viewBox="0 0 ${W} ${e.length * 28 + 4}" role="img">`;
    e.forEach(([k, v], i) => {
      const w = (v / max) * (W - 140);
      s += `<text x="0" y="${i * 28 + 18}" font-size="12.5" fill="#5f7068">${esc(k)}</text><rect x="100" y="${i * 28 + 5}" width="${Math.max(w, 2)}" height="17" rx="4" fill="${colorFn(k)}"/><text x="${106 + w}" y="${i * 28 + 18}" font-size="12.5" font-weight="700">${v}</text>`;
    });
    return s + '</svg>';
  }

  function donut(data) {
    const total = Object.values(data).reduce((a, b) => a + b, 0) || 1;
    let a0 = -Math.PI / 2;
    const R = 70;
    const r = 42;
    const cx = 90;
    const cy = 90;
    let s = `<svg class="chart" viewBox="0 0 330 180" role="img">`;
    Object.entries(data).forEach(([k, v], i) => {
      const a1 = a0 + (v / total) * Math.PI * 2 - (v === total ? 0.0001 : 0);
      const large = a1 - a0 > Math.PI ? 1 : 0;
      const p = (ang, rad) => `${cx + rad * Math.cos(ang)} ${cy + rad * Math.sin(ang)}`;
      if (v) s += `<path d="M${p(a0, R)} A${R} ${R} 0 ${large} 1 ${p(a1, R)} L${p(a1, r)} A${r} ${r} 0 ${large} 0 ${p(a0, r)} Z" fill="${TYPE_COLOR[k]}"><title>${k}: ${v}</title></path>`;
      s += `<circle cx="200" cy="${50 + i * 30}" r="6" fill="${TYPE_COLOR[k]}"/><text x="212" y="${55 + i * 30}" font-size="13">${k}: <tspan font-weight="700">${v}</tspan> (${Math.round((v / total) * 100)}%)</text>`;
      a0 = a1;
    });
    s += `<text x="${cx}" y="${cy + 5}" text-anchor="middle" font-size="18" font-weight="800">${Object.values(data).reduce((a, b) => a + b, 0)}</text></svg>`;
    return s;
  }

  function map(recs) {
    // Pakistan bounding box (approx): lat 23.5-36, lng 66-75.5
    const W = 620;
    const H = 330;
    const X = (lng) => 30 + ((lng - 66) / 9.5) * (W - 60);
    const Y = (lat) => H - 20 - ((lat - 23.5) / 12.5) * (H - 40);
    let s = `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img"><rect width="${W}" height="${H}" rx="10" fill="#eef4f0"/>`;
    for (let la = 24; la <= 36; la += 2) s += `<line x1="20" x2="${W - 20}" y1="${Y(la)}" y2="${Y(la)}" stroke="#dbe6df"/><text x="24" y="${Y(la) - 3}" font-size="10" fill="#8a9a92">${la}&deg;N</text>`;
    for (let ln = 66; ln <= 75; ln += 3) s += `<line y1="15" y2="${H - 15}" x1="${X(ln)}" x2="${X(ln)}" stroke="#dbe6df"/><text x="${X(ln) + 3}" y="${H - 6}" font-size="10" fill="#8a9a92">${ln}&deg;E</text>`;
    for (const r of M.REGIONS) {
      const [la, ln] = M.REGION_CENTER[r];
      s += `<circle cx="${X(ln)}" cy="${Y(la)}" r="34" fill="#ffffff" stroke="#c9d8cf" stroke-dasharray="4 3"/><text x="${X(ln)}" y="${Y(la) - 40}" text-anchor="middle" font-size="12" font-weight="700" fill="#12382a">${M.REGION_NAMES[r]}</text>`;
    }
    for (const v of recs) {
      if (v.lat === null || v.lng === null) continue;
      if (v.track.length > 1) s += `<polyline points="${v.track.map((p) => `${X(p.lng)},${Y(p.lat)}`).join(' ')}" fill="none" stroke="${TYPE_COLOR[v.type]}" stroke-width="1.2" opacity=".7"/>`;
      // exaggerate spread inside each region so points are distinguishable at country scale
      const [la, ln] = M.REGION_CENTER[v.region] || [v.lat, v.lng];
      const dx = Math.max(-1, Math.min(1, (v.lng - ln) / 0.06)) * 26;
      const dy = Math.max(-1, Math.min(1, (v.lat - la) / 0.06)) * 26;
      s += `<circle cx="${X(ln) + dx}" cy="${Y(la) - dy}" r="4.5" fill="${TYPE_COLOR[v.type]}" stroke="#fff" stroke-width="1"><title>${esc(v.site)} (${v.type}) ${v.lat.toFixed(4)}, ${v.lng.toFixed(4)}</title></circle>`;
    }
    return s + '</svg>';
  }

  // ------------------------------------------------------------- render
  async function load() {
    try {
      [stats, { records }] = await Promise.all([api('/api/admin/stats'), api('/api/admin/records')]);
    } catch {
      return;
    }
    const T = stats.totals;
    const kpi = (n, l, cls = '') => `<div class="card kpi ${cls}"><div class="n">${n}</div><div class="l">${l}</div></div>`;
    $('#kpis').innerHTML =
      kpi(T.records, 'Records collected') +
      kpi(T.photos, 'Photos') +
      kpi(T.observations, 'Observations') +
      kpi(T.gpsPoints, 'GPS track points') +
      kpi(T.researchers, 'Researchers') +
      kpi(T.devices, 'Devices synced') +
      kpi(T.syncs, 'Sync sessions') +
      kpi(T.openConflicts, 'Open conflicts', T.openConflicts ? 'bad' : '') +
      kpi(fmtBytes(T.mediaBytes), `Media stored (${T.mediaFiles} files)`);
    $('#cDays').innerHTML = columnChart(stats.perDay, '#1f7a4d');
    $('#cType').innerHTML = donut({ soil: stats.byType.soil || 0, water: stats.byType.water || 0, wildlife: stats.byType.wildlife || 0 });
    const live = records.filter((r) => !r.deleted);
    $('#cMap').innerHTML = map(live);
    $('#mapLegend').innerHTML = Object.entries(TYPE_COLOR).map(([k, c]) => `<span><span class="dot" style="background:${c}"></span>${k}</span>`).join('') + '<span>lines = GPS track logs</span>';
    const names = Object.fromEntries(stats.users.map((u) => [u.username, u.name]));
    $('#cUser').innerHTML = hbars(Object.fromEntries(Object.entries(stats.byResearcher).map(([k, v]) => [names[k] || k, v])), () => '#2f7fc1');
    $('#cSync').innerHTML = columnChart(stats.syncsPerDay, '#b7791f', 120);

    $('#tRegions').innerHTML =
      '<tr><th>Region</th><th>Records</th><th>Avg pH</th><th>Avg temp (&deg;C)</th><th>Species seen</th><th>Researchers</th></tr>' +
      Object.values(stats.byRegion).map((r) => `<tr><td><b>${esc(r.name)}</b></td><td>${r.records}</td><td>${r.avgPh ?? '-'}</td><td>${r.avgTemp ?? '-'}</td><td>${r.species}</td><td>${r.researchers}</td></tr>`).join('');

    const recName = Object.fromEntries(records.map((r) => [r.id, r.site || r.id.slice(0, 8)]));
    const open = stats.conflicts.filter((c) => c.status === 'open').length;
    $('#confNote').textContent = open ? `(${open} need review)` : '(none open)';
    $('#tConf').innerHTML =
      '<tr><th>When</th><th>Record</th><th>Field</th><th>Kept (newer)</th><th>Overwritten</th><th>Status</th><th></th></tr>' +
      (stats.conflicts.length
        ? stats.conflicts
            .map(
              (c) => `<tr><td>${fmt(c.at)}</td><td>${esc(recName[c.recordId] || c.recordId)}</td><td>${esc(c.field)}</td>
              <td><span class="v">${esc(JSON.stringify(c.winner.v))}</span> by ${esc(names[c.winner.by] || c.winner.by)}</td>
              <td><span class="v">${esc(JSON.stringify(c.loser.v))}</span> by ${esc(names[c.loser.by] || c.loser.by)}</td>
              <td class="st-${c.status}">${c.status}</td>
              <td>${c.status === 'open' ? `<button class="small" data-c="${c.id}" data-choice="keep">Keep newer</button> <button class="small ghost" data-c="${c.id}" data-choice="restore">Restore overwritten</button>` : esc('by ' + (names[c.resolvedBy] || c.resolvedBy))}</td></tr>`,
            )
            .join('')
        : '<tr><td colspan="7" class="muted">No conflicts yet. Edit the same field of one record on two offline devices to create one.</td></tr>');

    $('#tDev').innerHTML =
      '<tr><th>Device</th><th>User</th><th>Last sync</th><th>Syncs</th><th>Changes pushed</th></tr>' +
      stats.devices.map((d) => `<tr><td>${esc(d.device.slice(0, 11))}</td><td>${esc(names[d.user] || d.user)}</td><td>${fmt(d.last)}</td><td>${d.syncs}</td><td>${d.opsPushed}</td></tr>`).join('');
    $('#tSync').innerHTML =
      '<tr><th>Time</th><th>User</th><th>Pushed</th><th>Pulled</th></tr>' +
      stats.recentSyncs.map((s) => `<tr><td>${new Date(s.at).toLocaleTimeString()}</td><td>${esc(names[s.user] || s.user)}</td><td>${s.pushed}</td><td>${s.pulled}</td></tr>`).join('');
    renderRecords(names);
    $('#updated').textContent = 'Updated ' + new Date().toLocaleTimeString();
  }

  function renderRecords(names) {
    const q = $('#search').value.trim().toLowerCase();
    const list = records
      .filter((r) => !r.deleted)
      .filter((r) => !q || [r.site, r.species, r.notes, r.createdBy, names[r.createdBy], r.type, M.REGION_NAMES[r.region]].join(' ').toLowerCase().includes(q))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    $('#tRecs').innerHTML =
      '<tr><th>Type</th><th>Site</th><th>Region</th><th>Values</th><th>Media</th><th>Edited by</th><th>Updated</th></tr>' +
      list
        .slice(0, 300)
        .map((r) => {
          const vals = [r.ph !== null ? 'pH ' + r.ph : '', r.temp !== null ? r.temp + '&deg;C' : '', r.species ? esc(r.species) + (r.count !== null ? ' x' + r.count : '') : '', r.turbidity !== null ? r.turbidity + ' NTU' : '', r.moisture !== null ? r.moisture + '% moist' : ''].filter(Boolean).join(', ');
          return `<tr><td><span class="badge b-${r.type}">${r.type}</span></td><td>${esc(r.site)}</td><td>${esc(M.REGION_NAMES[r.region])}</td><td>${vals}</td><td>${r.photos.length} photo, ${r.track.length} GPS pts, ${r.observations.length} obs</td><td>${r.editors.map((u) => esc(names[u] || u)).join(', ')}</td><td>${fmt(r.updatedAt)}</td></tr>`;
        })
        .join('');
  }

  $('#search').addEventListener('input', () => stats && renderRecords(Object.fromEntries(stats.users.map((u) => [u.username, u.name]))));
  $('#tConf').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-c]');
    if (!b) return;
    const r = await api('/api/admin/conflicts/' + b.dataset.c, { choice: b.dataset.choice });
    toast(r.ok ? (b.dataset.choice === 'restore' ? 'Overwritten value restored - all devices will receive it on next sync' : 'Newer value kept') : r.error, r.ok ? '' : 'bad');
    load();
  });
  setInterval(() => token && document.visibilityState === 'visible' && load(), 5000);
  show();
})();
