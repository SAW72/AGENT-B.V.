/**
 * Durable storage adapters for Cloudflare Durable Objects and offline Node tests.
 * FileStorage writes an initialization marker and fails closed if the state file vanishes.
 */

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
      if (corrupted) {
        throw Object.assign(new Error("Refusing to write to corrupted durable ledger."), {
          code: "storage_corrupted",
        });
      }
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
  };
}
