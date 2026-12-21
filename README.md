# EcoSync: Offline-First Field Data Collection

[![Tests](https://github.com/shayanmalik786/EcoSync-Offline-Field-Data-App/actions/workflows/test.yml/badge.svg)](https://github.com/shayanmalik786/EcoSync-Offline-Field-Data-App/actions/workflows/test.yml)
![Node.js](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)
![Dependencies](https://img.shields.io/badge/runtime%20dependencies-0-brightgreen)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A browser-based app for environmental researchers working in remote areas with zero or intermittent internet.
It works fully offline on tablets and phones, stores rich media (photos and GPS logs), synchronises automatically
with a central server when connectivity returns, and correctly merges data when several researchers edit the
same regional dataset at the same time while offline.

Built by **Shayan Malik** (CS-23053) as a Complex Engineering Problem for the Internet Computing course,
Department of Computer & Information Systems Engineering, NED University of Engineering & Technology.

## Screenshots

| Researcher app (offline-capable PWA) | Admin dashboard (analytics) |
|---|---|
| <img src="docs/screenshots/researcher-app.png" width="280" alt="EcoSync researcher app"> | <img src="docs/screenshots/admin-dashboard.png" width="560" alt="EcoSync admin dashboard"> |

## Tech stack

- **Frontend:** vanilla JavaScript PWA, Service Worker, IndexedDB, Geolocation API
- **Backend:** Node.js `http` module with zero runtime dependencies, file-based durable store
- **Sync:** operation log, Hybrid Logical Clocks, field-level CRDT-style merge shared by client and server
- **Testing:** `node:test` unit and integration tests, Puppeteer end-to-end test in a real browser

## Run it (needs only Node.js 20+, no other installs)

```bash
git clone https://github.com/shayanmalik786/EcoSync-Offline-Field-Data-App.git
cd EcoSync-Offline-Field-Data-App
npm run seed      # optional: 2 weeks of demo data so the admin analytics have content
npm start         # server on http://localhost:3000
```

| Page | URL | Login |
|---|---|---|
| Researcher app (user dashboard) | http://localhost:3000/ | `ali / ali123`, `sara / sara123`, `hamza / hamza123` |
| Admin dashboard (analytics) | http://localhost:3000/admin | `admin / admin123` |

> These are demo accounts built into the prototype. Change them before deploying anywhere public.

Tests: `npm test` (13 tests, no installs). Real-browser test: `npm install` then `npm run test:e2e` (needs Chrome; set `CHROME_PATH` if it is not in a standard location). The server port can be changed with `PORT=4000 npm start`.

## How to demo offline + conflicts on one laptop

1. Open the researcher app in **Chrome** and log in as `ali`. Open a **second Chrome profile or an Incognito window** and log in as `sara` (separate storage = separate tablet).
2. Go offline: press F12 → **Network** tab → change "No throttling" to **Offline** (or stop the server with Ctrl+C).
3. Reload: the app still opens (service worker). Create a record, use **Use demo GPS**, **Simulate walk**, add a photo and an observation. It shows **NOT SYNCED**.
4. Go back online (set Network to "No throttling" / restart the server). It syncs by itself within seconds.
5. Conflict: put both windows offline, edit the **same record**: change pH in both, plus a different field in each. Go online in both → both fields kept, newer pH wins, Ali gets a notice, the admin dashboard lists the conflict with **Keep newer / Restore overwritten**.

On a real phone/tablet over Wi-Fi, browsers require HTTPS for offline features (service worker, GPS), so put the server behind HTTPS (for example a reverse proxy or a tunnel). `localhost` works without HTTPS.

## Software features

| Feature | How |
|---|---|
| Works with zero internet | Service worker caches the app (stale-while-revalidate) |
| Data stored on the device | IndexedDB: records, outbox queue, photos as Blobs, sync cursor, clock state |
| Rich media: photos | Camera/file input, compressed to max 1600 px JPEG on the device, SHA-256 content address |
| Rich media: GPS | Single fix with accuracy, plus GPS **track log** (watchPosition); demo/simulated GPS for laptops |
| Automatic sync | On reconnect (`online` event), every 10 s, and after each change: upload photos → push outbox → pull others (cursor based, paged) |
| Concurrent offline edits | Operation log + **Hybrid Logical Clocks** + per-field last-writer-wins, grow-only observations, per-photo add/remove: every device converges to the identical result |
| Conflict handling | Same-field concurrent edits detected on the server, researcher notified, admin can keep or restore |
| Idempotent and safe | Every change has a unique id: retries never duplicate; corrupt photo uploads rejected by hash check; server-side validation of every field; a researcher cannot write as another user |
| Durable server | Atomic file writes (temp file + rename), survives restart |
| User dashboard | My records, pending changes, offline storage used, charts by type and by day, regional dataset tabs, sync notices |
| Admin dashboard | KPIs, records per day, by type (donut), by researcher, sync activity, sample-location map with GPS tracks, per-region analytics (avg pH, avg temperature, species), conflicts with resolve buttons, devices, recent syncs, searchable record table, live refresh every 5 s |

## Workflow

1. Researcher logs in once online; the session is stored on the device.
2. In the field (offline) every save becomes **operations** (create / set field / add observation / add photo), applied to the local copy and queued in the **outbox**.
3. When the network returns: photos upload first (server verifies SHA-256), then `POST /api/sync` sends the outbox and receives every operation after the device's **cursor**.
4. The same merge code (`shared/merge.js`) runs on the device and on the server, so all copies converge regardless of order.
5. If two researchers changed the same field without seeing each other's value, the newer edit wins, the server logs a **conflict**, and the admin decides; a restore is sent as a new edit that reaches every device.

## Additional complexity added

- Hybrid Logical Clocks (correct ordering even when device clocks are wrong)
- Field-level CRDT-style merge with a proven convergence test (2,000 random operations in 30 orders give identical results)
- Content-addressed, deduplicated, hash-verified media
- Photo compression on the device to save storage and bandwidth
- GPS track logs, not just single points
- Server-side validation and per-user authorship enforcement
- Real-browser end-to-end test (offline reload, offline create with photo, two devices, conflict, admin restore)

## Project structure

```
shared/merge.js        HLC clock, validation, merge rules (used by browser AND server)
server/index.js        HTTP API + static files (no dependencies)
server/store.js        records, operation log, conflicts, devices, users, media, analytics
public/index.html      researcher app        public/app.js       its logic
public/localdb.js      IndexedDB wrapper     public/sw.js        service worker (offline)
public/admin.html      admin dashboard       public/admin.js     charts and tables
scripts/seed.js        demo data             test/               merge, server and e2e tests
docs/                  screenshots and demo video script
```

## License

[MIT](LICENSE) © 2026 Shayan Malik
