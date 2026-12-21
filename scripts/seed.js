#!/usr/bin/env node
'use strict';
/**
 * Fill the server with realistic demo data (2 weeks of field work by 3 researchers)
 * so the admin analytics have something to show.
 *   npm run seed            (only if the database has no records yet)
 *   npm run seed -- --reset (wipe data/ first)
 * Run it while the server is STOPPED.
 */
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const M = require('../shared/merge');
const { Store } = require('../server/store');

const DATA = path.join(__dirname, '..', 'data');
if (process.argv.includes('--reset')) fs.rmSync(DATA, { recursive: true, force: true });
const store = new Store(DATA);
if (Object.keys(store.db.records).length) {
  console.log('Database already has records. Use  npm run seed -- --reset  to start over.');
  process.exit(0);
}

let s = 7;
const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

// --- tiny PNG encoder for procedural "field photos"
function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function png(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      const o = y * (w * 3 + 1) + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
function fieldPhoto(type, seed) {
  const sky = [135 + (seed % 40), 190, 230];
  const ground = { soil: [150, 110, 70], water: [50, 120, 170], wildlife: [70, 140, 80] }[type];
  const hz = 70 + (seed % 30);
  return png(320, 200, (x, y) => {
    const n = Math.sin(x * 0.07 + seed) * 6 + Math.sin(y * 0.11 + seed * 2) * 5;
    if (y < hz + Math.sin(x / 30 + seed) * 8) return sky.map((c) => Math.max(0, Math.min(255, c + n)));
    const d = (y - hz) / 130;
    return ground.map((c) => Math.max(0, Math.min(255, Math.round(c * (0.75 + d * 0.4) + n * 2))));
  });
}

const SITES = {
  'thar-desert': ['Mithi dune ridge', 'Nagarparkar granite base', 'Islamkot well 2', 'Chachro scrubland', 'Diplo seasonal pond', 'Karoonjhar foothills'],
  'indus-delta': ['Keti Bandar creek', 'Shah Bandar mangroves', 'Kharo Chan channel', 'Sajan Wah mudflat', 'Jati estuary point 4', 'Bhambore shoreline'],
  'margalla-hills': ['Trail 3 stream', 'Trail 5 ridge', 'Saidpur village spring', 'Daman-e-Koh slope', 'Rawal lake inlet', 'Shah Allah Ditta caves'],
};
const SPECIES = {
  'thar-desert': ['Chinkara gazelle', 'Indian peafowl', 'Desert monitor lizard', 'Great Indian bustard'],
  'indus-delta': ['Indus river dolphin', 'Mangrove crab', 'Greater flamingo', 'Mudskipper'],
  'margalla-hills': ['Rhesus macaque', 'Barking deer', 'Leopard (pugmarks)', 'Kalij pheasant'],
};
const OBS = ['Sample taken 0.5 m from the bank', 'Strong wind, readings repeated twice', 'Plastic waste visible nearby', 'Recent rainfall in the area', 'Soil crusted on the surface', 'Algae on the water surface', 'Tracks found leading north', 'Area recently grazed by livestock'];
const USERS = ['ali', 'sara', 'hamza'];
const admin = { username: 'admin', role: 'admin' };
const now = Date.now();
// seed timestamps are written directly (not via a live clock) so they can be back-dated
let ctr = 0;
const stamp = (ms, user) => M.fmtTs(Math.floor(ms), ctr++ % 10000, 'seed-' + user);

let total = 0;
let photos = 0;
for (let i = 0; i < 72; i++) {
  const user = USERS[i % 3 === 0 ? 0 : Math.floor(rnd() * 3)];
  const region = M.REGIONS[Math.floor(rnd() * 3)];
  const type = pick(['soil', 'water', 'wildlife']);
  const dayAgo = Math.floor(rnd() * 14);
  const t = now - dayAgo * 86400000 - Math.floor(rnd() * 8 * 3600000) - 3600000;
  const ts = () => stamp(t + 1000 + Math.floor(rnd() * 600000), user);
  const id = M.uid('r');
  const ops = [{ opId: M.uid('o'), recordId: id, kind: 'create', type, region, ts: stamp(t, user), by: user }];
  const set = (field, value) => ops.push({ opId: M.uid('o'), recordId: id, kind: 'set', field, value, ts: ts(), by: user });
  const [cla, cln] = M.REGION_CENTER[region];
  const lat = round(cla + (rnd() - 0.5) * 0.1, 5);
  const lng = round(cln + (rnd() - 0.5) * 0.1, 5);
  set('site', pick(SITES[region]));
  set('lat', lat);
  set('lng', lng);
  set('accuracy', round(3 + rnd() * 12));
  if (type === 'soil') {
    set('ph', round(region === 'thar-desert' ? 7.6 + rnd() * 1.2 : 6.2 + rnd() * 1.4, 2));
    set('moisture', round(region === 'thar-desert' ? 2 + rnd() * 8 : 15 + rnd() * 25));
    set('temp', round(region === 'thar-desert' ? 34 + rnd() * 9 : 18 + rnd() * 10));
  } else if (type === 'water') {
    set('ph', round(region === 'indus-delta' ? 7.4 + rnd() * 1.1 : 6.8 + rnd() * 1, 2));
    set('turbidity', round(region === 'indus-delta' ? 40 + rnd() * 120 : 2 + rnd() * 25));
    set('temp', round(region === 'thar-desert' ? 27 + rnd() * 6 : 16 + rnd() * 12));
  } else {
    set('species', pick(SPECIES[region]));
    set('count', 1 + Math.floor(rnd() * 14));
    set('temp', round(region === 'margalla-hills' ? 15 + rnd() * 10 : 26 + rnd() * 12));
  }
  if (rnd() < 0.3) {
    const tr = [];
    let p = { lat, lng };
    for (let k = 0; k < 20 + Math.floor(rnd() * 20); k++) {
      p = { lat: round(p.lat + (rnd() - 0.45) * 0.0012, 6), lng: round(p.lng + (rnd() - 0.45) * 0.0012, 6) };
      tr.push({ ...p, t: t + k * 30000 });
    }
    set('track', tr);
  }
  const nObs = Math.floor(rnd() * 3);
  for (let k = 0; k < nObs; k++) {
    const who = k === 0 ? user : pick(USERS);
    ops.push({ opId: M.uid('o'), recordId: id, kind: 'obs', obsId: M.uid('ob'), text: pick(OBS), ts: stamp(Math.min(now - 60000, t + 3600000 * (k + 1)), who), by: who });
  }
  if (rnd() < 0.22) {
    const buf = fieldPhoto(type, i);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    store.putMedia(hash, buf, 'image/png');
    ops.push({ opId: M.uid('o'), recordId: id, kind: 'photo', hash, present: true, name: `field_${i}.png`, size: buf.length, ts: ts(), by: user });
    photos++;
  }
  const r = store.applyOps(ops, { device: 'seed-' + user, user: admin });
  if (r.rejected.length) throw new Error('seed op rejected: ' + JSON.stringify(r.rejected[0]));
  total++;
}
// back-dated device + sync history so the analytics have a timeline
for (const u of USERS) {
  for (let d = 13; d >= 0; d--) {
    const n = 1 + Math.floor(rnd() * 4);
    for (let k = 0; k < n; k++) store.db.syncs.push({ at: now - d * 86400000 - Math.floor(rnd() * 36e6), device: 'tablet-' + u, user: u, pushed: Math.floor(rnd() * 25), pulled: Math.floor(rnd() * 40), rejected: 0 });
  }
  store.db.devices['tablet-' + u] = { device: 'tablet-' + u, user: u, first: now - 14 * 864e5, last: now - Math.floor(rnd() * 864e5), syncs: 30, opsPushed: 200 + Math.floor(rnd() * 200) };
}
store.db.syncs.sort((a, b) => a.at - b.at);
store.save(true);
console.log(`Seeded ${total} records, ${photos} photos, sync history for ${USERS.length} researchers.`);
