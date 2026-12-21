/**
 * Local offline database (IndexedDB) - lives inside the browser on the tablet/phone.
 *   records : merged copy of every record this device knows
 *   outbox  : changes made on this device that the server has not confirmed yet
 *   media   : photos as binary Blobs (key = SHA-256 hash), with an "uploaded" flag
 *   meta    : device id, login session, sync cursor, clock state
 */
(function () {
  'use strict';
  const NAME = 'ecosync';
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('records', { keyPath: 'id' });
        db.createObjectStore('outbox', { keyPath: 'n', autoIncrement: true }).createIndex('opId', 'op.opId', { unique: true });
        db.createObjectStore('media', { keyPath: 'hash' });
        db.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  function tx(stores, mode, fn) {
    return open().then(
      (db) =>
        new Promise((resolve, reject) => {
          const t = db.transaction(stores, mode);
          let result;
          Promise.resolve(fn(t)).then((r) => (result = r), reject);
          t.oncomplete = () => resolve(result);
          t.onerror = () => reject(t.error);
          t.onabort = () => reject(t.error || new Error('transaction aborted'));
        }),
    );
  }
  const req2p = (r) => new Promise((res, rej) => ((r.onsuccess = () => res(r.result)), (r.onerror = () => rej(r.error))));

  const LocalDB = {
    open,
    getMeta: (k) => tx(['meta'], 'readonly', (t) => req2p(t.objectStore('meta').get(k))),
    setMeta: (k, v) => tx(['meta'], 'readwrite', (t) => t.objectStore('meta').put(v, k)),
    allRecords: () => tx(['records'], 'readonly', (t) => req2p(t.objectStore('records').getAll())),
    getRecord: (id) => tx(['records'], 'readonly', (t) => req2p(t.objectStore('records').get(id))),
    /** Apply ops to local records (+ optionally queue them in the outbox) in ONE transaction. */
    applyOps(ops, { queue = false, apply }) {
      return tx(['records', 'outbox'], 'readwrite', async (t) => {
        const rs = t.objectStore('records');
        const cache = {};
        const results = [];
        for (const op of ops) {
          let rec = cache[op.recordId] || (await req2p(rs.get(op.recordId))) || EcoMerge.emptyRecord(op.recordId);
          const r = apply(rec, op);
          cache[op.recordId] = rec;
          results.push({ op, ...r });
          if (queue) t.objectStore('outbox').add({ op });
        }
        for (const rec of Object.values(cache)) rs.put(rec);
        return results;
      });
    },
    outbox: (limit = 500) =>
      tx(['outbox'], 'readonly', (t) =>
        new Promise((resolve) => {
          const out = [];
          t.objectStore('outbox').openCursor().onsuccess = (e) => {
            const c = e.target.result;
            if (!c || out.length >= limit) return resolve(out);
            out.push(c.value);
            c.continue();
          };
        }),
      ),
    outboxCount: () => tx(['outbox'], 'readonly', (t) => req2p(t.objectStore('outbox').count())),
    removeFromOutbox: (opIds) =>
      tx(['outbox'], 'readwrite', async (t) => {
        const idx = t.objectStore('outbox').index('opId');
        for (const id of opIds) {
          const key = await req2p(idx.getKey(id));
          if (key !== undefined) t.objectStore('outbox').delete(key);
        }
      }),
    putMedia: (m) => tx(['media'], 'readwrite', (t) => t.objectStore('media').put(m)),
    getMedia: (hash) => tx(['media'], 'readonly', (t) => req2p(t.objectStore('media').get(hash))),
    allMedia: () => tx(['media'], 'readonly', (t) => req2p(t.objectStore('media').getAll())),
    clearAll: () => tx(['records', 'outbox', 'media', 'meta'], 'readwrite', (t) => ['records', 'outbox', 'media', 'meta'].forEach((s) => t.objectStore(s).clear())),
  };
  self.LocalDB = LocalDB;
})();
