'use strict';
/**
 * EcoSync central server (no external dependencies).
 *
 *  Static app:     /                 researcher app (offline PWA)
 *                  /admin            admin dashboard
 *  API:            POST /api/login
 *                  GET  /api/me
 *                  POST /api/sync                  push local ops + pull remote ops (cursor based)
 *                  PUT  /api/media/:sha256         upload a photo (content-addressed, idempotent)
 *                  GET  /api/media/:sha256
 *                  GET  /api/admin/stats           analytics (admin)
 *                  GET  /api/admin/records         all records (admin)
 *                  POST /api/admin/conflicts/:id   resolve a conflict (admin)
 *                  GET  /api/health
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('./store');

const PUBLIC = path.join(__dirname, '..', 'public');
const SHARED = path.join(__dirname, '..', 'shared');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const MAX_JSON = 6 * 1024 * 1024;
const MAX_MEDIA = 8 * 1024 * 1024;

function createServer({ dataDir, quiet = false } = {}) {
  const store = new Store(dataDir || path.join(__dirname, '..', 'data'));
  const log = (...a) => !quiet && console.log('[ecosync]', ...a);

  const send = (res, code, obj, headers = {}) => {
    res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(obj));
  };

  const readBody = (req, limit) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > limit) {
          reject(Object.assign(new Error('body too large'), { status: 413 }));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });

  const readJson = async (req) => {
    const buf = await readBody(req, MAX_JSON);
    try {
      return JSON.parse(buf.toString('utf8') || '{}');
    } catch {
      throw Object.assign(new Error('invalid JSON'), { status: 400 });
    }
  };

  const userOf = (req) => {
    const h = req.headers.authorization || '';
    return store.auth(h.startsWith('Bearer ') ? h.slice(7) : null);
  };

  function serveStatic(res, file) {
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        return res.end('not found');
      }
      res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      res.end(data);
    });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    // ---------------------------------------------------------- static
    if (req.method === 'GET' && !p.startsWith('/api/')) {
      if (p === '/' || p === '/index.html') return serveStatic(res, path.join(PUBLIC, 'index.html'));
      if (p === '/admin' || p === '/admin.html') return serveStatic(res, path.join(PUBLIC, 'admin.html'));
      if (p === '/merge.js') return serveStatic(res, path.join(SHARED, 'merge.js'));
      const safe = path.normalize(p).replace(/^(\.\.[/\\])+/, '');
      const file = path.join(PUBLIC, safe);
      if (!file.startsWith(PUBLIC)) return send(res, 403, { error: 'forbidden' });
      return serveStatic(res, file);
    }

    // ------------------------------------------------------------- API
    if (p === '/api/health') return send(res, 200, { ok: true, time: Date.now() });

    if (p === '/api/login' && req.method === 'POST') {
      const b = await readJson(req);
      const r = store.login(String(b.username || '').toLowerCase().trim(), b.password);
      if (!r) return send(res, 401, { error: 'wrong username or password' });
      log(`login ${r.user.username}`);
      return send(res, 200, r);
    }

    const user = userOf(req);
    if (!user) return send(res, 401, { error: 'login required' });

    if (p === '/api/me' && req.method === 'GET') return send(res, 200, { user });

    if (p === '/api/sync' && req.method === 'POST') {
      const b = await readJson(req);
      const device = typeof b.device === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(b.device) ? b.device : 'unknown';
      const ops = Array.isArray(b.ops) ? b.ops.slice(0, 1000) : [];
      const cursor = Number.isInteger(b.cursor) && b.cursor >= 0 ? b.cursor : 0;
      const pushed = store.applyOps(ops, { device, user });
      const pulled = store.opsSince(cursor, 500);
      const missingMedia = [];
      for (const op of ops) if (op && op.kind === 'photo' && op.present && /^[a-f0-9]{64}$/.test(op.hash) && !store.hasMedia(op.hash)) missingMedia.push(op.hash);
      store.recordSync({ device, user, pushed: pushed.applied.length, pulled: pulled.ops.length, rejected: pushed.rejected.length });
      if (ops.length || pulled.ops.length) log(`sync ${user.username}/${device.slice(0, 8)}: +${pushed.applied.length} pushed, ${pulled.ops.length} pulled, ${pushed.rejected.length} rejected, ${pushed.conflicts} conflicts`);
      return send(res, 200, { applied: pushed.applied, rejected: pushed.rejected, conflicts: pushed.conflicts, ops: pulled.ops, cursor: pulled.cursor, more: pulled.more, missingMedia, serverTime: Date.now() });
    }

    const mm = p.match(/^\/api\/media\/([a-f0-9]{64})$/);
    if (mm) {
      const hash = mm[1];
      if (req.method === 'PUT') {
        const type = String(req.headers['content-type'] || '');
        if (!type.startsWith('image/')) return send(res, 415, { error: 'only images are accepted' });
        if (store.hasMedia(hash)) {
          req.resume();
          return send(res, 200, { ok: true, existed: true });
        }
        const buf = await readBody(req, MAX_MEDIA);
        const r = store.putMedia(hash, buf, type);
        return r.ok ? send(res, 201, { ok: true }) : send(res, 400, { error: r.reason });
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (!store.hasMedia(hash)) return send(res, 404, { error: 'not found' });
        let type = 'image/jpeg';
        try {
          type = fs.readFileSync(store.mediaPath(hash) + '.type', 'utf8');
        } catch {
          /* default */
        }
        res.writeHead(200, { 'content-type': type, 'cache-control': 'private, max-age=31536000, immutable' });
        if (req.method === 'HEAD') return res.end();
        return fs.createReadStream(store.mediaPath(hash)).pipe(res);
      }
    }

    // ----------------------------------------------------------- admin
    if (p.startsWith('/api/admin/')) {
      if (user.role !== 'admin') return send(res, 403, { error: 'admin only' });
      if (p === '/api/admin/stats' && req.method === 'GET') return send(res, 200, store.stats());
      if (p === '/api/admin/records' && req.method === 'GET') return send(res, 200, { records: store.views() });
      const cm = p.match(/^\/api\/admin\/conflicts\/([A-Za-z0-9_-]+)$/);
      if (cm && req.method === 'POST') {
        const b = await readJson(req);
        if (!['keep', 'restore'].includes(b.choice)) return send(res, 400, { error: 'choice must be keep or restore' });
        const r = store.resolveConflict(cm[1], b.choice, user);
        return r.ok ? send(res, 200, { ok: true }) : send(res, 400, { error: r.reason });
      }
    }
    return send(res, 404, { error: 'not found' });
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
      if (!res.headersSent) send(res, err.status || 500, { error: err.status ? err.message : 'internal error' });
      if (!err.status) console.error('[ecosync] error', err);
    });
  });

  return {
    server,
    store,
    listen(port = 3000, host = '0.0.0.0') {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port)));
    },
    close() {
      store.flush();
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

module.exports = { createServer };

if (require.main === module) {
  const port = Number(process.env.PORT || process.argv.find((a) => a.startsWith('--port='))?.split('=')[1] || 3000);
  const app = createServer({});
  app.listen(port).then((p) => {
    console.log(`[ecosync] server running`);
    console.log(`[ecosync]   researcher app : http://localhost:${p}/`);
    console.log(`[ecosync]   admin dashboard: http://localhost:${p}/admin`);
    console.log(`[ecosync]   logins: admin/admin123, ali/ali123, sara/sara123, hamza/hamza123`);
  });
  const stop = () => {
    console.log('[ecosync] saving and shutting down');
    app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
