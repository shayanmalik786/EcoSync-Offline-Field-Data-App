'use strict';
/**
 * End-to-end test in a REAL Chrome browser (puppeteer-core):
 *  - app loads with NO network (service worker)
 *  - a researcher creates a record with photo + GPS + observation while offline
 *  - it syncs automatically when the network returns (record + photo reach the server)
 *  - a second researcher on another device receives it, including the photo
 *  - both edit the same record offline -> devices converge, admin sees the conflict,
 *    restores the overwritten value, and it reaches every device
 * Needs Chrome/Chromium. Set CHROME_PATH if it is not at a standard location.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { createServer } = require('../server');

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch {
  /* skipped below */
}
const CHROME = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', 'C:/Program Files/Google/Chrome/Application/chrome.exe', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));

function tinyPng() {
  const crc32 = (b) => {
    let c = ~0;
    for (const x of b) {
      c ^= x;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return ~c >>> 0;
  };
  const chunk = (t, d) => {
    const l = Buffer.alloc(4);
    l.writeUInt32BE(d.length);
    const td = Buffer.concat([Buffer.from(t), d]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc32(td));
    return Buffer.concat([l, td, c]);
  };
  const w = 64;
  const h = 48;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set([x * 4, 120, y * 5], y * (w * 3 + 1) + 1 + x * 3);
  const ih = Buffer.alloc(13);
  ih.writeUInt32BE(w, 0);
  ih.writeUInt32BE(h, 4);
  ih[8] = 8;
  ih[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const until = async (fn, ms = 15000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timeout waiting for ' + what);
    await new Promise((r) => setTimeout(r, 150));
  }
};

test('real browser: offline create with photo, auto sync, second device, concurrent offline edits, admin restore', { skip: (!puppeteer || !CHROME) && 'puppeteer-core or Chrome not available', timeout: 180000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eco-e2e-'));
  const app = createServer({ dataDir: dir, quiet: true });
  const port = await app.listen(0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  const imgFile = path.join(dir, 'sample.png');
  fs.writeFileSync(imgFile, tinyPng());
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const errors = [];
  try {
    async function device(user, pass) {
      const ctx = await browser.createBrowserContext(); // separate storage = separate tablet
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`${user}: ${e.message}`));
      await page.goto(base + '/', { waitUntil: 'load' });
      await page.type('#lu', user);
      await page.type('#lp', pass);
      await page.click('#loginForm button');
      await page.waitForSelector('#appView:not(.hidden)');
      await until(() => page.evaluate(() => !!navigator.serviceWorker.controller), 15000, 'service worker');
      return { page, ctx };
    }
    const state = (page) => page.evaluate(() => {
      const S = window.__eco.state();
      return { views: S.views, pending: S.pendingCount, online: S.online, notices: S.notices };
    });
    const setVal = (page, sel, v) => page.$eval(sel, (el, val) => (el.value = val), v);
    const goOnline = async (page) => {
      await page.setOfflineMode(false);
      await page.evaluate(() => window.__eco.sync('test'));
      await until(async () => (await state(page)).pending === 0 && (await state(page)).online, 20000, 'sync');
    };

    // ---------- Device A (Ali) ----------
    const A = await device('ali', 'ali123');
    await A.page.setOfflineMode(true);
    await A.page.reload({ waitUntil: 'load' }); // must open from the service worker cache
    await A.page.waitForSelector('#appView:not(.hidden)');
    assert.equal(await A.page.$eval('#net', (e) => e.textContent), 'OFFLINE');

    // create a record offline: values + demo GPS + simulated track + photo + observation
    await A.page.click('#newBtn');
    await A.page.select('#fType', 'water');
    await A.page.select('#fRegion', 'indus-delta');
    await setVal(A.page, '#fSite', 'Keti Bandar creek');
    await setVal(A.page, '#fPh', '7.4');
    await setVal(A.page, '#fTurb', '85');
    await A.page.click('#gpsDemo');
    await A.page.click('#trackDemo');
    const input = await A.page.$('#photoIn');
    await input.uploadFile(imgFile);
    await until(() => A.page.$$eval('#mPhotos img', (x) => x.length), 10000, 'photo processed');
    await setVal(A.page, '#obsIn', 'Water is brown after rain');
    await A.page.click('#obsAdd');
    await A.page.click('#recForm button[type=submit]');
    let sa = await until(async () => {
      const s = await state(A.page);
      return s.views.length === 1 && s;
    }, 10000, 'local record');
    assert.ok(sa.pending > 0, 'changes queued in the outbox');
    assert.match(await A.page.$eval('#recList', (e) => e.textContent), /NOT SYNCED/);
    assert.equal(app.store.views().length, 0, 'server has nothing yet');
    const rec = sa.views[0];
    assert.equal(rec.ph, 7.4);
    assert.equal(rec.track.length, 25);
    assert.equal(rec.photos.length, 1);

    // it must survive a reload while still offline (IndexedDB)
    await A.page.reload({ waitUntil: 'load' });
    await A.page.waitForSelector('#appView:not(.hidden)');
    assert.equal((await state(A.page)).views.length, 1);

    // ---------- back online: automatic sync ----------
    await goOnline(A.page);
    const sv = app.store.views();
    assert.equal(sv.length, 1);
    assert.equal(sv[0].site, 'Keti Bandar creek');
    assert.equal(sv[0].observations.length, 1);
    assert.ok(app.store.hasMedia(sv[0].photos[0].hash), 'photo uploaded to the server');

    // ---------- Device B (Sara) receives it, including the photo ----------
    const B = await device('sara', 'sara123');
    await until(async () => (await state(B.page)).views.length === 1, 15000, 'B pulls record');
    await until(() => B.page.$eval('#recList img', (i) => i.src.startsWith('blob:')).catch(() => false), 15000, 'photo downloaded on B');

    // ---------- both go OFFLINE and edit the same record ----------
    await A.page.setOfflineMode(true);
    await B.page.setOfflineMode(true);
    const edit = async (page, fields) => {
      await page.click('.rec');
      await page.waitForSelector('#modal:not(.hidden)');
      for (const [sel, v] of Object.entries(fields)) await setVal(page, sel, v);
      await page.click('#recForm button[type=submit]');
      await until(async () => (await state(page)).pending > 0, 5000, 'edit queued');
    };
    await edit(A.page, { '#fPh': '7.1', '#fNotes': 'Ali: sampled at low tide' });
    await new Promise((r) => setTimeout(r, 30));
    await edit(B.page, { '#fPh': '6.2', '#fTemp': '29.5' });

    await goOnline(A.page);
    await goOnline(B.page);
    await A.page.evaluate(() => window.__eco.sync('test'));
    await until(async () => (await state(A.page)).views[0].temp === 29.5, 10000, 'A receives B edit');
    const va = (await state(A.page)).views[0];
    const vb = (await state(B.page)).views[0];
    const strip = (v) => ({ ...v });
    assert.deepEqual(strip(va), strip(vb), 'both devices converged to the identical record');
    assert.equal(va.ph, 6.2, 'later edit wins on the same field');
    assert.equal(va.notes, 'Ali: sampled at low tide', "Ali's other field kept");
    assert.equal(va.temp, 29.5, "Sara's other field kept");
    assert.ok((await state(A.page)).notices.some((n) => /Sara's newer edit replaced your value of "ph"/.test(n.text)), 'Ali is notified');

    // ---------- admin dashboard ----------
    const ctx = await browser.createBrowserContext();
    const adm = await ctx.newPage();
    adm.on('pageerror', (e) => errors.push('admin: ' + e.message));
    await adm.goto(base + '/admin', { waitUntil: 'load' });
    await adm.type('#lp', 'admin123');
    await adm.click('#loginForm button');
    await adm.waitForSelector('#appView:not(.hidden)');
    await until(() => adm.$eval('#kpis', (e) => /Records collected/.test(e.textContent)), 10000, 'admin KPIs');
    assert.match(await adm.$eval('#kpis', (e) => e.textContent), /1Open conflicts/);
    assert.ok(await adm.$('#cDays svg rect'), 'chart drawn');
    assert.ok(await adm.$('#cMap svg circle'), 'map drawn');
    await adm.click('button[data-choice="restore"]');
    await until(async () => (await adm.$eval('#tConf', (e) => e.textContent)).includes('restored'), 10000, 'conflict restored');
    await A.page.evaluate(() => window.__eco.sync('test'));
    await until(async () => (await state(A.page)).views[0].ph === 7.1, 10000, 'restored value reaches device A');
    await B.page.evaluate(() => window.__eco.sync('test'));
    await until(async () => (await state(B.page)).views[0].ph === 7.1, 10000, 'restored value reaches device B');

    assert.deepEqual(errors, [], 'no JavaScript errors in any page');
  } finally {
    await browser.close();
    await app.close();
  }
});
