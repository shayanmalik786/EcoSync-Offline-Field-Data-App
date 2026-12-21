'use strict';
/**
 * Central cloud store.
 *  - records   : materialised current state of every record (merged)
 *  - ops       : append-only log of every accepted operation with a global sequence
 *                number; clients pull "everything after seq N" (their cursor)
 *  - conflicts : concurrent edits to the same field, kept for admin review
 *  - devices, syncs, users, sessions
 * Saved atomically to data/db.json (write temp file, then rename), so a crash
 * mid-write can never leave a half-written database.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const M = require('../shared/merge');

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, h] = stored.split(':');
  const a = Buffer.from(h, 'hex');
  const b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DEFAULT_USERS = [
  { username: 'admin', name: 'Dr. Admin', role: 'admin', password: 'admin123' },
  { username: 'ali', name: 'Ali Raza', role: 'researcher', password: 'ali123' },
  { username: 'sara', name: 'Sara Khan', role: 'researcher', password: 'sara123' },
  { username: 'hamza', name: 'Hamza Ahmed', role: 'researcher', password: 'hamza123' },
];

class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'db.json');
    this.mediaDir = path.join(dir, 'media');
    fs.mkdirSync(this.mediaDir, { recursive: true });
    this.saveTimer = null;
    this.load();
    this.hlc = new M.HLC('server', this.db.hlc);
  }

  load() {
    let db = null;
    if (fs.existsSync(this.file)) db = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    if (!db) {
      db = { seq: 0, records: {}, ops: [], opIndex: {}, conflicts: [], devices: {}, syncs: [], users: {}, sessions: {}, hlc: null };
      for (const u of DEFAULT_USERS) db.users[u.username] = { username: u.username, name: u.name, role: u.role, pw: hashPassword(u.password) };
    }
    this.db = db;
  }

  save(now = false) {
    const write = () => {
      this.saveTimer = null;
      this.db.hlc = this.hlc.state();
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.db));
      fs.renameSync(tmp, this.file);
    };
    if (now) {
      if (this.saveTimer) clearTimeout(this.saveTimer);
      return write();
    }
    if (!this.saveTimer) this.saveTimer = setTimeout(write, 150);
  }

  flush() {
    if (this.saveTimer) this.save(true);
  }

  // ------------------------------------------------------------- auth
  login(username, password) {
    const u = this.db.users[username];
    if (!u || !checkPassword(String(password), u.pw)) return null;
    const token = crypto.randomBytes(24).toString('hex');
    this.db.sessions[token] = { username, created: Date.now() };
    this.save();
    return { token, user: { username: u.username, name: u.name, role: u.role } };
  }

  auth(token) {
    const s = token && this.db.sessions[token];
    if (!s) return null;
    const u = this.db.users[s.username];
    return u ? { username: u.username, name: u.name, role: u.role } : null;
  }

  // -------------------------------------------------------------- sync
  /**
   * Apply a batch of ops pushed by a device.
   * @returns {{applied:string[], rejected:{opId,reason}[], conflicts:number}}
   */
  applyOps(ops, { device, user }) {
    const applied = [];
    const rejected = [];
    let newConflicts = 0;
    for (const op of ops) {
      const err = M.validateOp(op);
      if (err) {
        rejected.push({ opId: op && op.opId, reason: err });
        continue;
      }
      if (op.by !== user.username && user.role !== 'admin') {
        rejected.push({ opId: op.opId, reason: 'op author does not match the logged-in user' });
        continue;
      }
      if (this.db.opIndex[op.opId]) {
        applied.push(op.opId); // already have it: idempotent
        continue;
      }
      let rec = this.db.records[op.recordId];
      if (!rec) {
        if (op.kind !== 'create') {
          // ops for a record whose create has not arrived yet are still stored;
          // the record materialises when it does (order-independent)
        }
        rec = this.db.records[op.recordId] = M.emptyRecord(op.recordId);
      }
      // Conflict detection: a "set" made without having seen the current value.
      if (op.kind === 'set') {
        const cur = rec.fields[op.field];
        const concurrent = cur && cur.by !== op.by && (op.base || '') < cur.ts && JSON.stringify(cur.v) !== JSON.stringify(op.value);
        if (concurrent && op.field !== 'track') {
          const opWins = M.later(op.ts, cur.ts);
          const winner = opWins ? { v: op.value, by: op.by, ts: op.ts } : cur;
          const loser = opWins ? cur : { v: op.value, by: op.by, ts: op.ts };
          this.db.conflicts.push({ id: M.uid('c'), recordId: op.recordId, field: op.field, winner, loser, status: 'open', at: Date.now() });
          newConflicts++;
        }
      }
      this.hlc.receive(op.ts);
      M.applyOp(rec, op);
      const seq = ++this.db.seq;
      this.db.ops.push({ seq, op, device, at: Date.now() });
      this.db.opIndex[op.opId] = seq;
      applied.push(op.opId);
    }
    if (applied.length || rejected.length) this.save();
    return { applied, rejected, conflicts: newConflicts };
  }

  /** Ops after a cursor, oldest first. */
  opsSince(cursor, limit = 500) {
    const ops = this.db.ops;
    // binary search: ops are sorted by seq
    let lo = 0;
    let hi = ops.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ops[mid].seq <= cursor) lo = mid + 1;
      else hi = mid;
    }
    const slice = ops.slice(lo, lo + limit);
    return { ops: slice.map((x) => x.op), cursor: slice.length ? slice[slice.length - 1].seq : cursor, more: lo + limit < ops.length };
  }

  recordSync({ device, user, pushed, pulled, rejected }) {
    const d = (this.db.devices[device] ||= { device, user: user.username, first: Date.now(), syncs: 0, opsPushed: 0 });
    d.user = user.username;
    d.last = Date.now();
    d.syncs++;
    d.opsPushed += pushed;
    this.db.syncs.push({ at: Date.now(), device, user: user.username, pushed, pulled, rejected });
    if (this.db.syncs.length > 5000) this.db.syncs.splice(0, this.db.syncs.length - 5000);
    this.save();
  }

  // ------------------------------------------------------------- media
  mediaPath(hash) {
    return path.join(this.mediaDir, hash);
  }

  hasMedia(hash) {
    return fs.existsSync(this.mediaPath(hash));
  }

  putMedia(hash, buf, type) {
    const actual = crypto.createHash('sha256').update(buf).digest('hex');
    if (actual !== hash) return { ok: false, reason: 'hash mismatch (corrupt upload)' };
    if (!this.hasMedia(hash)) {
      const tmp = this.mediaPath(hash) + '.tmp';
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, this.mediaPath(hash));
      fs.writeFileSync(this.mediaPath(hash) + '.type', type || 'image/jpeg');
    }
    return { ok: true };
  }

  // ----------------------------------------------------------- admin
  resolveConflict(id, choice, admin) {
    const c = this.db.conflicts.find((x) => x.id === id);
    if (!c) return { ok: false, reason: 'not found' };
    if (c.status !== 'open') return { ok: false, reason: 'already resolved' };
    if (choice === 'restore') {
      // Re-apply the losing value as a NEW edit by the admin, so every device converges on it.
      const op = { opId: M.uid('o'), recordId: c.recordId, kind: 'set', field: c.field, value: c.loser.v, ts: this.hlc.now(), by: admin.username, base: this.db.records[c.recordId].fields[c.field].ts };
      this.applyOps([op], { device: 'admin-console', user: admin });
    }
    c.status = choice === 'restore' ? 'restored' : 'kept';
    c.resolvedBy = admin.username;
    c.resolvedAt = Date.now();
    this.save();
    return { ok: true };
  }

  views() {
    return Object.values(this.db.records).filter((r) => r.createdAt).map(M.view);
  }

  stats() {
    const recs = this.views().filter((r) => !r.deleted);
    const count = (arr, key) => arr.reduce((m, x) => ((m[x[key]] = (m[x[key]] || 0) + 1), m), {});
    const day = (ms) => new Date(ms).toISOString().slice(0, 10);
    const days = [];
    for (let i = 13; i >= 0; i--) days.push(day(Date.now() - i * 86400000));
    const perDay = Object.fromEntries(days.map((d) => [d, 0]));
    for (const r of recs) if (perDay[day(r.createdAt)] !== undefined) perDay[day(r.createdAt)]++;
    const syncDay = Object.fromEntries(days.map((d) => [d, 0]));
    for (const s of this.db.syncs) if (syncDay[day(s.at)] !== undefined) syncDay[day(s.at)]++;
    let mediaBytes = 0;
    let mediaFiles = 0;
    for (const f of fs.readdirSync(this.mediaDir)) {
      if (f.endsWith('.type') || f.endsWith('.tmp')) continue;
      mediaFiles++;
      mediaBytes += fs.statSync(path.join(this.mediaDir, f)).size;
    }
    const avg = (arr) => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null);
    const byRegion = {};
    for (const reg of M.REGIONS) {
      const rr = recs.filter((r) => r.region === reg);
      byRegion[reg] = {
        name: M.REGION_NAMES[reg],
        records: rr.length,
        avgPh: avg(rr.filter((r) => r.ph !== null).map((r) => r.ph)),
        avgTemp: avg(rr.filter((r) => r.temp !== null).map((r) => r.temp)),
        species: [...new Set(rr.filter((r) => r.type === 'wildlife' && r.species).map((r) => r.species))].length,
        researchers: [...new Set(rr.flatMap((r) => r.editors))].length,
      };
    }
    const users = Object.values(this.db.users).map((u) => ({ username: u.username, name: u.name, role: u.role }));
    return {
      generatedAt: Date.now(),
      totals: {
        records: recs.length,
        photos: recs.reduce((s, r) => s + r.photos.length, 0),
        observations: recs.reduce((s, r) => s + r.observations.length, 0),
        gpsPoints: recs.reduce((s, r) => s + r.track.length, 0),
        researchers: users.filter((u) => u.role === 'researcher').length,
        devices: Object.keys(this.db.devices).length,
        syncs: this.db.syncs.length,
        ops: this.db.seq,
        openConflicts: this.db.conflicts.filter((c) => c.status === 'open').length,
        mediaFiles,
        mediaBytes,
      },
      byType: count(recs, 'type'),
      byResearcher: count(recs, 'createdBy'),
      byRegion,
      perDay,
      syncsPerDay: syncDay,
      devices: Object.values(this.db.devices).sort((a, b) => b.last - a.last),
      conflicts: this.db.conflicts.slice().reverse().slice(0, 100),
      recentSyncs: this.db.syncs.slice(-15).reverse(),
      users,
    };
  }
}

module.exports = { Store, hashPassword };
