// Standalone rollback check. It uses only its own Durable Object storage.
import { DurableObjectStorageAdapter } from "../../src/storage.mjs";

const EXISTING = "rollback-check:existing";
const NEW_KEYS = Array.from({ length: 130 }, (_, i) => "rollback-check:new:" + String(i).padStart(3, "0"));

function newPuts() {
  const puts = {};
  for (const key of NEW_KEYS) puts[key] = { value: key };
  return puts;
}

function message(err) {
  return String(err && err.message ? err.message : err);
}

export class RollbackCheckDO {
  constructor(ctx) {
    this.ctx = ctx;
    this.storage = ctx.storage;
  }

  async fetch() {
    let result;
    await this.ctx.blockConcurrencyWhile(async () => {
      result = await this.run();
    });
    return Response.json(result);
  }

  async read() {
    const all = await this.storage.list();
    return {
      remainingNewKeys: NEW_KEYS.filter((key) => all.has(key)).length,
      existingKeySurvived:
        all.has(EXISTING) && JSON.stringify(all.get(EXISTING)) === JSON.stringify({ value: "original" }),
    };
  }

  async run() {
    const storage = this.storage;
    const adapter = new DurableObjectStorageAdapter(storage);
    const result = {
      transactionExists: typeof storage.transaction === "function",
      commitThrew: false,
      error: null,
      remainingNewKeys: null,
      existingKeySurvived: false,
      firstChunkWritten: false,
      control: null,
      cleanedUp: false,
      pass: false,
    };
    let checkFailed = false;
    try {
      await storage.deleteAll();

      // Control: a valid commit writes every new key and deletes the existing key.
      await storage.put(EXISTING, { value: "original" });
      await adapter.commit({ puts: newPuts(), deletes: [EXISTING] });
      const control = await this.read();
      result.control = {
        ...control,
        pass: control.remainingNewKeys === NEW_KEYS.length && !control.existingKeySurvived,
      };
      await storage.deleteAll();

      await storage.put(EXISTING, { value: "original" });
      const puts = newPuts();
      // Storage refuses to clone functions. The adapter writes puts in chunks of 128,
      // so this value, at index 129, is in the second chunk.
      puts[NEW_KEYS[129]] = () => {};

      // Read inside the real transaction after a write fails, to confirm the first
      // chunk had been written. All writes still go directly to the real storage.
      const observed = !result.transactionExists ? adapter : new DurableObjectStorageAdapter({
        transaction: (fn) => storage.transaction((txn) => fn({
          put: async (chunk) => {
            try {
              await txn.put(chunk);
            } catch (err) {
              result.firstChunkWritten = (await txn.get(NEW_KEYS[0])) !== undefined;
              throw err;
            }
          },
          delete: (keys) => txn.delete(keys),
        })),
      });
      try {
        await observed.commit({ puts, deletes: [EXISTING] });
      } catch (err) {
        result.commitThrew = true;
        result.error = message(err);
      }
      Object.assign(result, await this.read());
    } catch (err) {
      checkFailed = true;
      result.error = message(err);
    } finally {
      try {
        await storage.deleteAll();
        result.cleanedUp = (await storage.list()).size === 0;
      } catch {
        result.cleanedUp = false;
      }
    }
    result.pass = Boolean(
      !checkFailed &&
      result.commitThrew &&
      result.remainingNewKeys === 0 &&
      result.existingKeySurvived &&
      result.firstChunkWritten &&
      result.transactionExists &&
      result.control &&
      result.control.pass &&
      result.cleanedUp
    );
    return result;
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST") {
      return Response.json({ error: "Use POST / to run the rollback check." }, { status: 405 });
    }
    return env.ROLLBACK_CHECK.get(env.ROLLBACK_CHECK.newUniqueId()).fetch(request);
  },
};
