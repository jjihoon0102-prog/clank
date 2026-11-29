// IndexedDB storage: strategy vault, live signal journal, settings, learning history.
const DB_NAME = 'xau-scalper', VER = 1;
let dbp = null;

function open() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    let req;
    try { req = indexedDB.open(DB_NAME, VER); } catch (e) { rej(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('strategies')) db.createObjectStore('strategies', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('journal')) db.createObjectStore('journal', { keyPath: 'key' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('learnlog')) db.createObjectStore('learnlog', { keyPath: 'key' });
    };
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  return new Promise((res, rej) => {
    const t = db.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    Promise.resolve(fn(s)).then((v) => { out = v; });
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

export const store = {
  async putStrategy(s) { return tx('strategies', 'readwrite', (st) => st.put(s)); },
  async getStrategy(id) { return tx('strategies', 'readonly', (st) => reqP(st.get(id))); },
  async listStrategies() { return tx('strategies', 'readonly', (st) => reqP(st.getAll())); },
  async deleteStrategy(id) { return tx('strategies', 'readwrite', (st) => st.delete(id)); },
  async get(key, dflt = null) { try { const v = await tx('kv', 'readonly', (st) => reqP(st.get(key))); return v === undefined ? dflt : v; } catch { return dflt; } },
  async set(key, val) { try { return await tx('kv', 'readwrite', (st) => st.put(val, key)); } catch { return null; } },
  async addJournal(entry) { return tx('journal', 'readwrite', (st) => st.put(entry)); },
  async listJournal() { return tx('journal', 'readonly', (st) => reqP(st.getAll())); },
  async clearJournal() { return tx('journal', 'readwrite', (st) => st.clear()); },
  async addLearn(entry) { return tx('learnlog', 'readwrite', (st) => st.put(entry)); },
  async listLearn() { return tx('learnlog', 'readonly', (st) => reqP(st.getAll())); },
};
