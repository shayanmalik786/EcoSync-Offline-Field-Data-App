'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const M = require('../shared/merge');
const { createServer } = require('../server');

async function start(dir) {
  dir ||= fs.mkdtempSync(path.join(os.tmpdir(), 'eco-'));
  const app = createServer({ dataDir: dir, quiet: true });
  const port = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, p, body, token, headers = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(body && !(body instanceof Buffer) ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: body instanceof Buffer ? body : body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
    return { status: r.status, body: json };
  };
  const login = async (u, p) => (await api('POST', '/api/login', { username: u, password: p })).body.token;
  return { app, dir, base, api, login };
}

/** A tiny simulated device: local HLC + outbox, like the browser app. */
function device(user, name) {
  const hlc = new M.HLC(name);
  const seen = {}; // field ts this device has seen, per record
  return {
    hlc,
    create(recordId, type, region) {
      return { opId: M.uid('o'), recordId, kind: 'create', type, region, ts: hlc.now(), by: user };
    },
    set(recordId, field, value) {
      return { opId: M.uid('o'), recordId, kind: 'set', field, value, ts: hlc.now(), by: user, base: (seen[recordId] && seen[recordId][field]) || null };
    },
    see(ops) {
      for (const o of ops) {
        hlc.receive(o.ts);
        if (o.kind === 'set') ((seen[o.recordId] ||= {})[o.field] = o.ts);
      }
    },
  };
}

test('login, wrong password, auth required, static app served', async () => {
  const s = await start();
  try {
    assert.equal((await s.api('POST', '/api/login', { username: 'ali', password: 'nope' })).status, 401);
    assert.equal((await s.api('POST', '/api/sync', { ops: [] })).status, 401);
    const t = await s.login('ali', 'ali123');
    assert.equal((await s.api('GET', '/api/me', null, t)).body.user.role, 'researcher');
    assert.equal((await s.api('GET', '/api/admin/stats', null, t)).status, 403, 'researchers cannot open admin API');
    const html = await (await fetch(s.base + '/')).text();
    assert.match(html, /EcoSync/);
    assert.match(await (await fetch(s.base + '/admin')).text(), /Admin/);
    assert.match(await (await fetch(s.base + '/sw.js')).text(), /caches/);
    assert.equal((await fetch(s.base + '/../server/store.js')).status, 404);
  } finally {
    await s.app.close();
  }
});

test('push + pull through cursor; re-pushing the same ops is idempotent', async () => {
  const s = await start();
  try {
    const ta = await s.login('ali', 'ali123');
    const tb = await s.login('sara', 'sara123');
    const A = device('ali', 'devA');
    const rid = M.uid('r');
    const ops = [A.create(rid, 'water', 'indus-delta'), A.set(rid, 'site', 'Keti Bandar'), A.set(rid, 'ph', 7.4)];
    let r = await s.api('POST', '/api/sync', { device: 'devA', cursor: 0, ops }, ta);
    assert.equal(r.body.applied.length, 3);
    r = await s.api('POST', '/api/sync', { device: 'devA', cursor: r.body.cursor, ops }, ta); // retry after lost response
    assert.equal(r.body.applied.length, 3);
    assert.equal(s.app.store.db.seq, 3, 'no duplicates stored');
    const pull = await s.api('POST', '/api/sync', { device: 'devB', cursor: 0, ops: [] }, tb);
    assert.equal(pull.body.ops.length, 3);
    const rec = M.emptyRecord(rid);
    pull.body.ops.forEach((o) => M.applyOp(rec, o));
    assert.equal(M.view(rec).ph, 7.4);
  } finally {
    await s.app.close();
  }
});

test('OFFLINE CONCURRENT EDITS: two researchers edit the same record offline -> both devices converge, conflict logged for admin', async () => {
  const s = await start();
  try {
    const ta = await s.login('ali', 'ali123');
    const tb = await s.login('sara', 'sara123');
    const tadm = await s.login('admin', 'admin123');
    const A = device('ali', 'devA');
    const B = device('sara', 'devB');
    const rid = M.uid('r');
    // Ali creates the record and syncs; Sara pulls it
    let ra = await s.api('POST', '/api/sync', { device: 'devA', cursor: 0, ops: [A.create(rid, 'soil', 'thar-desert'), A.set(rid, 'ph', 6.8)] }, ta);
    A.see(ra.body.ops);
    let rb = await s.api('POST', '/api/sync', { device: 'devB', cursor: 0, ops: [] }, tb);
    B.see(rb.body.ops);
    // Both go OFFLINE and edit: different fields + the SAME field (ph)
    const offA = [A.set(rid, 'ph', 7.1), A.set(rid, 'moisture', 22)];
    const offB = [B.set(rid, 'ph', 6.2), B.set(rid, 'temp', 41)];
    // Back online in either order
    ra = await s.api('POST', '/api/sync', { device: 'devA', cursor: ra.body.cursor, ops: offA }, ta);
    rb = await s.api('POST', '/api/sync', { device: 'devB', cursor: rb.body.cursor, ops: offB }, tb);
    assert.equal(rb.body.conflicts, 1, 'same-field concurrent edit detected');
    ra = await s.api('POST', '/api/sync', { device: 'devA', cursor: ra.body.cursor, ops: [] }, ta);
    // Each device merges what it pulled into its own copy; both must equal the server
    const all = s.app.store.opsSince(0, 1000).ops;
    const local = (order) => {
      const r = M.emptyRecord(rid);
      order.forEach((o) => M.applyOp(r, o));
      return M.view(r);
    };
    const serverView = M.view(s.app.store.db.records[rid]);
    assert.deepEqual(local(all), serverView);
    assert.deepEqual(local(all.slice().reverse()), serverView, 'order independent');
    assert.equal(serverView.moisture, 22, "Ali's field kept");
    assert.equal(serverView.temp, 41, "Sara's field kept");
    assert.equal(serverView.ph, 6.2, 'later edit wins on the same field');
    // Admin sees the conflict and restores the overwritten value
    const st = await s.api('GET', '/api/admin/stats', null, tadm);
    assert.equal(st.body.totals.openConflicts, 1);
    const c = st.body.conflicts[0];
    assert.equal(c.loser.v, 7.1);
    assert.equal((await s.api('POST', `/api/admin/conflicts/${c.id}`, { choice: 'restore' }, tadm)).status, 200);
    rb = await s.api('POST', '/api/sync', { device: 'devB', cursor: rb.body.cursor, ops: [] }, tb);
    const rec = M.emptyRecord(rid);
    s.app.store.opsSince(0, 1000).ops.forEach((o) => M.applyOp(rec, o));
    assert.equal(M.view(rec).ph, 7.1, 'restored value reaches every device');
    assert.equal((await s.api('POST', `/api/admin/conflicts/${c.id}`, { choice: 'keep' }, tadm)).status, 400, 'cannot resolve twice');
  } finally {
    await s.app.close();
  }
});

test('invalid ops are rejected with a reason; a researcher cannot write as someone else', async () => {
  const s = await start();
  try {
    const ta = await s.login('ali', 'ali123');
    const A = device('ali', 'devA');
    const rid = M.uid('r');
    const bad = [{ ...A.set(rid, 'ph', 99) }, { ...A.create(rid, 'soil', 'thar-desert'), by: 'sara' }, { kind: 'drop table' }];
    const r = await s.api('POST', '/api/sync', { device: 'devA', cursor: 0, ops: bad }, ta);
    assert.equal(r.body.applied.length, 0);
    assert.equal(r.body.rejected.length, 3);
    assert.match(r.body.rejected[1].reason, /author/);
  } finally {
    await s.app.close();
  }
});

test('photos: content-addressed upload, corrupt upload refused, served back with immutable caching, missing media reported', async () => {
  const s = await start();
  try {
    const ta = await s.login('ali', 'ali123');
    const img = crypto.randomBytes(5000);
    const hash = crypto.createHash('sha256').update(img).digest('hex');
    const A = device('ali', 'devA');
    const rid = M.uid('r');
    const photoOp = { opId: M.uid('o'), recordId: rid, kind: 'photo', hash, present: true, name: 'heron.jpg', size: img.length, ts: A.hlc.now(), by: 'ali' };
    const r = await s.api('POST', '/api/sync', { device: 'devA', cursor: 0, ops: [A.create(rid, 'wildlife', 'indus-delta'), photoOp] }, ta);
    assert.deepEqual(r.body.missingMedia, [hash]);
    assert.equal((await s.api('PUT', `/api/media/${hash}`, Buffer.from('tampered'), ta, { 'content-type': 'image/jpeg' })).status, 400);
    assert.equal((await s.api('PUT', `/api/media/${hash}`, img, ta, { 'content-type': 'image/jpeg' })).status, 201);
    assert.equal((await s.api('PUT', `/api/media/${hash}`, img, ta, { 'content-type': 'image/jpeg' })).status, 200, 'second upload is a no-op');
    assert.equal((await s.api('PUT', `/api/media/${hash}`, img, ta, { 'content-type': 'text/html' })).status, 415);
    const got = await fetch(`${s.base}/api/media/${hash}`, { headers: { authorization: 'Bearer ' + ta } });
    assert.equal(got.status, 200);
    assert.match(got.headers.get('cache-control'), /immutable/);
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(img));
  } finally {
    await s.app.close();
  }
});

test('data survives a server restart (atomic file save)', async () => {
  const s = await start();
  const ta = await s.login('ali', 'ali123');
  const A = device('ali', 'devA');
  const rid = M.uid('r');
  await s.api('POST', '/api/sync', { device: 'devA', cursor: 0, ops: [A.create(rid, 'soil', 'margalla-hills'), A.set(rid, 'site', 'Trail 3')] }, ta);
  await s.app.close();
  const s2 = await start(s.dir);
  try {
    const tadm = await s2.login('admin', 'admin123');
    const recs = (await s2.api('GET', '/api/admin/records', null, tadm)).body.records;
    assert.equal(recs.length, 1);
    assert.equal(recs[0].site, 'Trail 3');
    assert.equal((await s2.api('GET', '/api/me', null, ta)).status, 200, 'session survives restart');
  } finally {
    await s2.app.close();
  }
});
