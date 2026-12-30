/**
 * Durable storage adapters for Cloudflare Durable Objects and offline Node tests.
 * FileStorage writes an initialization marker and fails closed if the state file vanishes.
 * commit() writes and deletes many keys together so a ledger save is atomic.
 */

function localListPage(entries, prefix, { limit, startAfter } = {}) {
  const out = {};
  const keys = [];
  for (const key of entries.keys()) {
    if (key.startsWith(prefix) && (!startAfter || key > startAfter)) keys.push(key);
  }
  keys.sort();
  for (const key of keys.slice(0, limit)) out[key] = structuredClone(entries.get(key));
  return out;
}

export class MemoryStorage {
  constructor() {
    this.map = new Map();
  }
  async get(key) {
    const val = this.map.get(key);
    return val === undefined ? undefined : structuredClone(val);
  }
  async put(key, value) {
    this.map.set(key, structuredClone(value));
  }
  async delete(key) {
    this.map.delete(key);
  }
  async listPage(prefix, options = {}) {
    return localListPage(this.map, prefix, options);
  }
  async list(prefix = "") {
    const out = {};
    for (const [key, value] of this.map.entries()) {
      if (key.startsWith(prefix)) out[key] = structuredClone(value);
    }
    return out;
  }
  commitIsAtomic() {
    return true;
  }
  async commit({ puts = {}, deletes = [] } = {}) {
    for (const key of deletes) this.map.delete(key);
    for (const [key, value] of Object.entries(puts)) {
      this.map.set(key, structuredClone(value));
    }
  }
}

export class DurableObjectStorageAdapter {
  constructor(doStorage) {
    this.doStorage = doStorage;
  }
  async get(key) {
    return this.doStorage.get(key);
  }
  async put(key, value) {
    await this.doStorage.put(key, value);
  }
  async delete(key) {
    await this.doStorage.delete(key);
  }
  async listPage(prefix, { limit, startAfter } = {}) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("listPage requires a positive limit.");
    const listed = await this.doStorage.list({
      prefix,
      limit,
      ...(startAfter ? { startAfter } : {}),
    });
    const out = {};
    const entries = listed instanceof Map ? listed.entries() : Object.entries(listed || {});
    for (const [key, value] of entries) out[key] = value;
    return out;
  }
  async list(prefix = "") {
    const listed = await this.doStorage.list({ prefix });
    const out = {};
    if (listed instanceof Map) {
      for (const [key, value] of listed.entries()) out[key] = value;
      return out;
    }
    for (const [key, value] of Object.entries(listed || {})) out[key] = value;
    return out;
  }
  commitIsAtomic() {
    return typeof this.doStorage.transaction === "function";
  }
  async commit({ puts = {}, deletes = [] } = {}) {
    const write = async (storage) => {
      const entries = puts && typeof puts === "object" ? puts : {};
      const putKeys = Object.keys(entries);
      // Durable Object put() and delete() accept at most 128 keys per call.
      for (let i = 0; i < putKeys.length; i += 128) {
        const chunk = {};
        for (const key of putKeys.slice(i, i + 128)) chunk[key] = entries[key];
        await storage.put(chunk);
      }
      for (let i = 0; i < deletes.length; i += 128) {
        await storage.delete(deletes.slice(i, i + 128));
      }
    };
    if (typeof this.doStorage.transaction === "function") {
      await this.doStorage.transaction(async (txn) => {
        await write(txn);
      });
      return;
    }
    await write(this.doStorage);
  }
}

/**
 * Node-only atomic file-backed storage (loaded dynamically only when used in Node).
 */
export async function createFileStorage(dirPath) {
  const fs = await import("node:fs");
  const path = await import("node:path");
  fs.mkdirSync(dirPath, { recursive: true });
  const markerPath = path.join(dirPath, ".initialized");
  const statePath = path.join(dirPath, "ledger.json");

  let cache = null;
  let corrupted = false;

  if (fs.existsSync(markerPath) && !fs.existsSync(statePath)) {
    corrupted = true;
  } else if (fs.existsSync(statePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch {
      corrupted = true;
    }
  } else {
    cache = {};
  }

  function flush() {
    const tmp = `${statePath}.tmp.${Date.now()}.${Math.random().toString(16).slice(2)}`;
    fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
    fs.renameSync(tmp, statePath);
    if (!fs.existsSync(markerPath)) {
      fs.writeFileSync(markerPath, "initialized\n", "utf8");
    }
  }

  function assertWritable() {
    if (corrupted) {
      throw Object.assign(new Error("Refusing to write to corrupted durable ledger."), {
        code: "storage_corrupted",
      });
    }
  }

  return {
    isCorrupted() {
      return corrupted;
    },
    async get(key) {
      if (corrupted) {
        throw Object.assign(new Error("Durable ledger state file missing or corrupt after initialization."), {
          code: "storage_corrupted",
        });
      }
      const v = cache[key];
      return v === undefined ? undefined : structuredClone(v);
    },
    async put(key, value) {
      assertWritable();
      cache[key] = structuredClone(value);
      flush();
    },
    async delete(key) {
      if (corrupted) {
        throw Object.assign(new Error("Refusing to mutate corrupted durable ledger."), {
          code: "storage_corrupted",
        });
      }
      delete cache[key];
      flush();
    },
    async listPage(prefix, options = {}) {
      if (corrupted) {
        throw Object.assign(new Error("Durable ledger state file missing or corrupted."), {
          code: "storage_corrupted",
        });
      }
      return localListPage(new Map(Object.entries(cache)), prefix, options);
    },
    async list(prefix = "") {
      if (corrupted) {
        throw Object.assign(new Error("Durable ledger state file missing or corrupt after initialization."), {
          code: "storage_corrupted",
        });
      }
      const out = {};
      for (const [key, value] of Object.entries(cache)) {
        if (key.startsWith(prefix)) out[key] = structuredClone(value);
      }
      return out;
    },
    commitIsAtomic() {
      return true;
    },
    async commit({ puts = {}, deletes = [] } = {}) {
      assertWritable();
      for (const key of deletes) delete cache[key];
      for (const [key, value] of Object.entries(puts)) {
        cache[key] = structuredClone(value);
      }
      flush();
    },
  };
}
