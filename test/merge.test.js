'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../shared/merge');

let n = 0;
const id = (p) => `${p}${String(++n).padStart(8, '0')}`;

test('HLC never goes backwards, even if the device clock jumps back', () => {
  const h = new M.HLC('devA');
  const a = h.now(1_000_000);
  const b = h.now(999_000); // clock went back 1 s
  const c = h.now(999_000);
  assert.ok(b > a && c > b);
});

test('HLC receive: our next timestamp is later than any timestamp we have seen', () => {
  const h = new M.HLC('devA');
  h.now(1000);
  const remote = M.fmtTs(5_000_000, 7, 'devB'); // another device far ahead
  h.receive(remote, 1000);
  assert.ok(h.now(1000) > remote);
});

test('validation rejects bad values and unknown fields', () => {
  const base = { opId: id('o'), recordId: id('r'), ts: M.fmtTs(1, 0, 'd1'), by: 'ali' };
  assert.equal(M.validateOp({ ...base, kind: 'create', type: 'soil', region: 'thar-desert' }), null);
  assert.match(M.validateOp({ ...base, kind: 'create', type: 'lava', region: 'thar-desert' }), /type/);
  assert.match(M.validateOp({ ...base, kind: 'set', field: 'ph', value: 15 }), /ph/);
  assert.match(M.validateOp({ ...base, kind: 'set', field: 'ph', value: '7' }), /ph/);
  assert.match(M.validateOp({ ...base, kind: 'set', field: 'password', value: 'x' }), /unknown field/);
  assert.match(M.validateOp({ ...base, kind: 'photo', hash: 'abc', present: true }), /hash/);
  assert.match(M.validateOp({ ...base, ts: 'yesterday', kind: 'set', field: 'ph', value: 7 }), /ts/);
});

test('different fields edited offline by two researchers are BOTH kept', () => {
  const r = M.emptyRecord('rec1');
  M.applyOp(r, { kind: 'create', type: 'water', region: 'indus-delta', ts: M.fmtTs(1, 0, 'a'), by: 'ali' });
  M.applyOp(r, { kind: 'set', field: 'ph', value: 7.2, ts: M.fmtTs(10, 0, 'a'), by: 'ali' });
  M.applyOp(r, { kind: 'set', field: 'temp', value: 24, ts: M.fmtTs(9, 0, 'b'), by: 'sara' });
  const v = M.view(r);
  assert.equal(v.ph, 7.2);
  assert.equal(v.temp, 24);
});

test('same field: the later edit wins and the overwritten value is reported', () => {
  const r = M.emptyRecord('rec2');
  M.applyOp(r, { kind: 'set', field: 'ph', value: 6.5, ts: M.fmtTs(10, 0, 'a'), by: 'ali' });
  const res = M.applyOp(r, { kind: 'set', field: 'ph', value: 7.9, ts: M.fmtTs(11, 0, 'b'), by: 'sara' });
  assert.equal(M.view(r).ph, 7.9);
  assert.equal(res.overwritten.v, 6.5);
  // an older edit arriving late does NOT overwrite
  M.applyOp(r, { kind: 'set', field: 'ph', value: 1, ts: M.fmtTs(5, 0, 'c'), by: 'hamza' });
  assert.equal(M.view(r).ph, 7.9);
});

test('observations are never lost (grow-only set); photos are per-photo last-writer-wins', () => {
  const r = M.emptyRecord('rec3');
  M.applyOp(r, { kind: 'obs', obsId: 'obs000001', text: 'heron seen', ts: M.fmtTs(3, 0, 'a'), by: 'ali' });
  M.applyOp(r, { kind: 'obs', obsId: 'obs000002', text: 'water murky', ts: M.fmtTs(3, 0, 'b'), by: 'sara' });
  const h = 'a'.repeat(64);
  M.applyOp(r, { kind: 'photo', hash: h, present: true, ts: M.fmtTs(4, 0, 'a'), by: 'ali' });
  M.applyOp(r, { kind: 'photo', hash: h, present: false, ts: M.fmtTs(6, 0, 'b'), by: 'sara' });
  M.applyOp(r, { kind: 'photo', hash: h, present: true, ts: M.fmtTs(5, 0, 'a'), by: 'ali' }); // older re-add: ignored
  const v = M.view(r);
  assert.equal(v.observations.length, 2);
  assert.equal(v.photos.length, 0);
});

test('CONVERGENCE: 2,000 random ops applied in 30 random orders (with duplicates) always give the identical record', () => {
  let s = 42;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const users = ['ali', 'sara', 'hamza'];
  const ops = [{ kind: 'create', type: 'soil', region: 'thar-desert', ts: M.fmtTs(1, 0, 'dA'), by: 'ali' }];
  for (let i = 0; i < 2000; i++) {
    const t = M.fmtTs(2 + Math.floor(rnd() * 500), Math.floor(rnd() * 3), pick(['dA', 'dB', 'dC']));
    const r = rnd();
    if (r < 0.6) ops.push({ kind: 'set', field: pick(['ph', 'temp', 'site', 'notes']), value: pick([1, 2, 3, 'x', 'y']) === 'x' ? 5 : Math.floor(rnd() * 14), ts: t, by: pick(users) });
    else if (r < 0.8) ops.push({ kind: 'obs', obsId: 'ob' + String(Math.floor(rnd() * 300)).padStart(6, '0'), text: 'note', ts: t, by: pick(users) });
    else ops.push({ kind: 'photo', hash: pick(['a', 'b', 'c']).repeat(64), present: rnd() < 0.5, ts: t, by: pick(users) });
  }
  // fix field/value pairs that the random generator made invalid for display purposes
  const reference = (() => {
    const r = M.emptyRecord('x');
    ops.forEach((o) => M.applyOp(r, o));
    return JSON.stringify(M.view(r));
  })();
  for (let k = 0; k < 30; k++) {
    const shuffled = ops.concat(ops.slice(0, 300)).sort(() => rnd() - 0.5); // reordered + duplicates
    const r = M.emptyRecord('x');
    shuffled.forEach((o) => M.applyOp(r, o));
    assert.equal(JSON.stringify(M.view(r)), reference);
  }
});
