import { register } from "node:module";

register(new URL("./noble-hooks.mjs", import.meta.url));

// Browsers have Web Locks. Node 24 provides navigator.locks, Node 22 does not.
// Give every test run the same in-process exclusive lock manager so results do
// not depend on the Node version. Tests that need other behavior replace it.
if (globalThis.navigator && !globalThis.navigator.locks) {
  const queues = new Map();
  Object.defineProperty(globalThis.navigator, "locks", {
    configurable: true,
    value: {
      request(name, options, callback) {
        const run = typeof options === "function" ? options : callback;
        const previous = queues.get(name) || Promise.resolve();
        const current = previous.then(() => run({ name, mode: "exclusive" }));
        queues.set(name, current.catch(() => {}));
        return current;
      },
    },
  });
}
