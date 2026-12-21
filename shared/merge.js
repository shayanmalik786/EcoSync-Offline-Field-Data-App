/**
 * EcoSync shared merge logic - used by BOTH the browser (offline copy) and the server.
 *
 * Every change is an "operation" (op). Ops are:
 *   - idempotent   : applying the same op twice changes nothing
 *   - commutative  : applying ops in any order gives the same final record
 * so two researchers who edit offline and sync later in any order always end
 * up with exactly the same data (convergence), without locks.
 *
 * Timestamps are Hybrid Logical Clocks (HLC): "<wall ms 13 digits>-<counter 4>-<device>".
 * They sort correctly as plain strings, never go backwards, and stay ordered
 * even when device clocks disagree.
 *
 * Merge rules per part of a record:
 *   fields (site, ph, temp, ...)  -> last-writer-wins per FIELD (by HLC), so
 *                                    edits to different fields never overwrite each other
 *   observations                  -> grow-only set (nobody's note is ever lost)
 *   photos                        -> per-photo last-writer-wins (add / remove)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.EcoMerge = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const TYPES = ['soil', 'water', 'wildlife'];
  const REGIONS = ['thar-desert', 'indus-delta', 'margalla-hills'];
  const REGION_NAMES = { 'thar-desert': 'Thar Desert', 'indus-delta': 'Indus Delta', 'margalla-hills': 'Margalla Hills' };
  const REGION_CENTER = { 'thar-desert': [24.7, 70.2], 'indus-delta': [24.1, 67.6], 'margalla-hills': [33.75, 73.05] };

  // ------------------------------------------------------------------ HLC
  function pad(n, w) {
    const s = String(n);
    return s.length >= w ? s : '0'.repeat(w - s.length) + s;
  }
  function fmtTs(wall, counter, device) {
    return pad(wall, 13) + '-' + pad(counter, 4) + '-' + device;
  }
  function parseTs(ts) {
    const [w, c] = ts.split('-');
    return { wall: Number(w), counter: Number(c) };
  }

  class HLC {
    constructor(device, state) {
      this.device = device;
      this.wall = (state && state.wall) || 0;
      this.counter = (state && state.counter) || 0;
    }
    /** Timestamp for a new local event. */
    now(physical = Date.now()) {
      if (physical > this.wall) {
        this.wall = physical;
        this.counter = 0;
      } else {
        this.counter++;
      }
      return fmtTs(this.wall, this.counter, this.device);
    }
    /** Merge a timestamp received from another device so ours stays ahead of it. */
    receive(ts, physical = Date.now()) {
      if (!ts) return;
      const r = parseTs(ts);
      const maxWall = Math.max(this.wall, r.wall, physical);
      if (maxWall === this.wall && maxWall === r.wall) this.counter = Math.max(this.counter, r.counter) + 1;
      else if (maxWall === this.wall) this.counter++;
      else if (maxWall === r.wall) this.counter = r.counter + 1;
      else this.counter = 0;
      this.wall = maxWall;
    }
    state() {
      return { wall: this.wall, counter: this.counter };
    }
  }

  const later = (a, b) => (a || '') > (b || ''); // HLC strings compare lexicographically
  // Does (tsA, valA) beat (tsB, valB)? Later timestamp wins; identical timestamps
  // (impossible from real clocks, but defended anyway) fall back to comparing the values,
  // so the outcome never depends on arrival order.
  function beats(tsA, valA, tsB, valB) {
    if (tsA !== tsB) return later(tsA, tsB);
    return JSON.stringify(valA) > JSON.stringify(valB);
  }

  // ----------------------------------------------------------- validation
  const FIELD_RULES = {
    site: (v) => typeof v === 'string' && v.length <= 100,
    ph: (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 14),
    temp: (v) => v === null || (typeof v === 'number' && v >= -50 && v <= 80),
    turbidity: (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 10000),
    moisture: (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 100),
    species: (v) => typeof v === 'string' && v.length <= 100,
    count: (v) => v === null || (Number.isInteger(v) && v >= 0 && v <= 1000000),
    notes: (v) => typeof v === 'string' && v.length <= 2000,
    lat: (v) => v === null || (typeof v === 'number' && v >= -90 && v <= 90),
    lng: (v) => v === null || (typeof v === 'number' && v >= -180 && v <= 180),
    accuracy: (v) => v === null || (typeof v === 'number' && v >= 0 && v <= 100000),
    track: (v) => Array.isArray(v) && v.length <= 5000 && v.every((p) => p && typeof p.lat === 'number' && typeof p.lng === 'number' && typeof p.t === 'number'),
    deleted: (v) => typeof v === 'boolean',
  };
  const FIELDS = Object.keys(FIELD_RULES);
  const HASH_RE = /^[a-f0-9]{64}$/;
  const ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
  const TS_RE = /^\d{13}-\d{4}-[A-Za-z0-9_-]{1,64}$/;

  /** Returns null if the op is valid, otherwise a reason string. */
  function validateOp(op) {
    if (!op || typeof op !== 'object') return 'op must be an object';
    if (typeof op.opId !== 'string' || !ID_RE.test(op.opId)) return 'bad opId';
    if (typeof op.recordId !== 'string' || !ID_RE.test(op.recordId)) return 'bad recordId';
    if (typeof op.ts !== 'string' || !TS_RE.test(op.ts)) return 'bad ts';
    if (typeof op.by !== 'string' || op.by.length < 1 || op.by.length > 40) return 'bad by';
    switch (op.kind) {
      case 'create':
        if (!TYPES.includes(op.type)) return 'bad type';
        if (!REGIONS.includes(op.region)) return 'bad region';
        return null;
      case 'set':
        if (!FIELD_RULES[op.field]) return 'unknown field';
        if (!FIELD_RULES[op.field](op.value)) return `invalid value for ${op.field}`;
        if (op.base !== undefined && op.base !== null && (typeof op.base !== 'string' || !TS_RE.test(op.base))) return 'bad base';
        return null;
      case 'obs':
        if (typeof op.obsId !== 'string' || !ID_RE.test(op.obsId)) return 'bad obsId';
        if (typeof op.text !== 'string' || op.text.length < 1 || op.text.length > 1000) return 'bad observation text';
        return null;
      case 'photo':
        if (typeof op.hash !== 'string' || !HASH_RE.test(op.hash)) return 'bad photo hash';
        if (typeof op.present !== 'boolean') return 'bad present flag';
        if (op.name !== undefined && (typeof op.name !== 'string' || op.name.length > 120)) return 'bad name';
        if (op.size !== undefined && (!Number.isInteger(op.size) || op.size < 0)) return 'bad size';
        return null;
      default:
        return 'unknown kind';
    }
  }

  // ------------------------------------------------------------------ apply
  function emptyRecord(id) {
    return { id, type: null, region: null, createdBy: null, createdAt: null, fields: {}, observations: {}, photos: {}, updatedAt: null };
  }

  /**
   * Apply one op to a record IN PLACE. Pure function of (record, op) -> same
   * result regardless of order, and a no-op when repeated.
   * @returns {{changed:boolean, overwritten?:{v:any,by:string,ts:string}}}
   */
  function applyOp(rec, op) {
    let changed = false;
    let overwritten;
    switch (op.kind) {
      case 'create':
        // The earliest create wins, so concurrent duplicate creates converge.
        if (!rec.createdAt || beats(rec.createdAt, rec.type + rec.region + rec.createdBy, op.ts, op.type + op.region + op.by)) {
          rec.type = op.type;
          rec.region = op.region;
          rec.createdBy = op.by;
          rec.createdAt = op.ts;
          changed = true;
        }
        break;
      case 'set': {
        const cur = rec.fields[op.field];
        if (!cur || beats(op.ts, op.value, cur.ts, cur.v)) {
          if (cur && cur.by !== op.by) overwritten = cur;
          rec.fields[op.field] = { v: op.value, ts: op.ts, by: op.by };
          changed = true;
        }
        break;
      }
      case 'obs': {
        const cur = rec.observations[op.obsId];
        // ids are random so clashes do not happen in practice; if they did, the earliest wins
        if (!cur || beats(cur.ts, cur.text + cur.by, op.ts, op.text + op.by)) {
          rec.observations[op.obsId] = { text: op.text, by: op.by, ts: op.ts };
          changed = true;
        }
        break;
      }
      case 'photo': {
        const cur = rec.photos[op.hash];
        if (!cur || beats(op.ts, op.present, cur.ts, cur.present)) {
          rec.photos[op.hash] = { present: op.present, ts: op.ts, by: op.by, name: op.name || (cur && cur.name) || 'photo.jpg', size: op.size || (cur && cur.size) || 0 };
          changed = true;
        }
        break;
      }
      default:
        break;
    }
    if (later(op.ts, rec.updatedAt)) rec.updatedAt = op.ts; // newest op seen, applied or not: order-independent
    return { changed, overwritten };
  }

  /** Flatten a record for display. */
  function view(rec) {
    const f = {};
    for (const k of FIELDS) f[k] = rec.fields[k] ? rec.fields[k].v : null;
    return {
      id: rec.id,
      type: rec.type,
      region: rec.region,
      createdBy: rec.createdBy,
      createdAt: rec.createdAt ? parseTs(rec.createdAt).wall : null,
      updatedAt: rec.updatedAt ? parseTs(rec.updatedAt).wall : null,
      ...f,
      deleted: !!f.deleted,
      track: f.track || [],
      observations: Object.entries(rec.observations).map(([id, o]) => ({ id, ...o, at: parseTs(o.ts).wall })).sort((a, b) => (a.ts === b.ts ? (a.id < b.id ? -1 : 1) : a.ts < b.ts ? -1 : 1)),
      photos: Object.entries(rec.photos).filter(([, p]) => p.present).map(([hash, p]) => ({ hash, name: p.name, size: p.size, by: p.by })).sort((a, b) => (a.hash < b.hash ? -1 : 1)),
      editors: [...new Set(Object.values(rec.fields).map((x) => x.by).concat(rec.createdBy ? [rec.createdBy] : []))].sort(),
    };
  }

  function uid(prefix = '') {
    const a = new Uint8Array(12);
    (typeof crypto !== 'undefined' && crypto.getRandomValues ? crypto : require('crypto').webcrypto).getRandomValues(a);
    return prefix + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  return { HLC, fmtTs, parseTs, later, beats, validateOp, applyOp, emptyRecord, view, uid, TYPES, REGIONS, REGION_NAMES, REGION_CENTER, FIELDS, FIELD_RULES };
});
