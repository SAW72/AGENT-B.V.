import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const configPath = "shared/thyreos-client/network.mjs";

// Existing tests pin independent expected values for the public testnet.
// The generated browser bundle is output, not a source file.
function sourceFiles(dir = root) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(root, full).split(path.sep).join("/");
    if ([".git", "node_modules", ".wrangler", "__pycache__", "test"].includes(entry.name)) continue;
    if (["public/app.bundle.js", "package-lock.json", "public/favicon.ico", configPath].includes(rel)) continue;
    if (entry.isDirectory()) files.push(...sourceFiles(full));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

async function loadWorker(dir) {
  const outfile = path.join(dir, "worker.mjs");
  await esbuild.build({
    entryPoints: [path.join(root, "worker.mjs")],
    outfile,
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "silent",
    plugins: [{
      name: "cloudflare-stubs",
      setup(build) {
        build.onResolve({ filter: /^cloudflare:(sockets|workers)$/ }, (args) => ({ path: args.path, namespace: "cf" }));
        build.onLoad({ filter: /.*/, namespace: "cf" }, () => ({
          contents: "export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export function connect() { throw new Error('unexpected connection'); }",
          loader: "js",
        }));
      },
    }],
  });
  return import(pathToFileURL(outfile).href + "?t=" + Math.random());
}

describe("single testnet configuration", () => {
  it("no other source file or README hardcodes the network settings", async () => {
    const { THYREOS_NETWORK: n, THYREOS_NETWORKS } = await import("../shared/thyreos-client/network.mjs");
    assert.deepEqual(Object.keys(THYREOS_NETWORKS), ["testnet"]);
    const values = [
      String(n.networkId),
      n.chainId,
      new URL(n.httpBase).host,
      new URL(n.faucetUrl).host,
      n.tcpHost,
      String(n.tcpPort),
      n.name,
    ];
    const violations = [];
    for (const file of sourceFiles()) {
      const text = readFileSync(path.join(root, file), "utf8");
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        const isComment = file.endsWith(".mjs") && /^\s*(\*|\/\*|\/\/)/.test(line);
        for (const value of new Set(values)) {
          if (!line.includes(value)) continue;
          // Documentation may use the descriptive network name; code and the page take it from config.
          if (value === n.name && (file.endsWith(".md") || file === "package.json" || isComment)) continue;
          violations.push(file + ":" + (index + 1) + " contains " + value);
        }
        if (file !== "public/index.html" && /connect-src[^"\n]*https?:\/\//.test(line)) {
          violations.push(file + ":" + (index + 1) + " hardcodes connect-src");
        }
      });
    }
    assert.deepEqual(violations, []);
  });

  it("shared constants, receipt links and security policy come from the configuration", async () => {
    const config = await import("../shared/thyreos-client/network.mjs");
    const version = await import("../shared/thyreos-client/version.mjs");
    const { SECURITY_HEADERS } = await import("../shared/thyreos-client/relay.mjs");
    const n = config.THYREOS_NETWORK;
    assert.equal(version.PINNED_NETWORK_ID, n.networkId);
    assert.equal(version.PINNED_CHAIN_ID, n.chainId);
    assert.equal(version.TESTNET_HTTP_BASE, n.httpBase);
    assert.equal(version.FAUCET_DRIP_URL, n.faucetUrl);
    assert.equal(version.TESTNET_TCP_HOST, n.tcpHost);
    assert.equal(version.TESTNET_TCP_PORT, n.tcpPort);
    assert.equal(config.receiptUrl("ab".repeat(32)), n.httpBase + "/v1/tx/" + "ab".repeat(32));
    assert.equal(
      SECURITY_HEADERS["Content-Security-Policy"].split("; ").find((part) => part.startsWith("connect-src ")),
      "connect-src 'self' " + n.httpBase,
    );
    for (const file of ["README.md", "shared/thyreos-client/README.md"]) {
      assert.match(readFileSync(path.join(root, file), "utf8"), /network\.mjs/);
    }
    const wrangler = readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
    assert.match(wrangler, /"THYREOS_NETWORK": "testnet"/);
  });

  it("refuses unknown, missing and inherited network names", async () => {
    const { selectThyreosNetwork } = await import("../shared/thyreos-client/network.mjs");
    for (const name of ["unknown", "", null, "__proto__", "constructor", 1]) {
      assert.throws(() => selectThyreosNetwork(name), (err) => err.code === "unknown_network");
    }
    const url = pathToFileURL(path.join(root, configPath)).href;
    const script =
      "globalThis.document = { documentElement: { getAttribute() { return 'unknown'; } } };" +
      "try { await import(" + JSON.stringify(url) + "); process.exitCode = 2; }" +
      "catch (err) { if (err.code !== 'unknown_network') throw err; }";
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
  });

  it("the Worker serves the configured testnet and refuses every request for an unknown network", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "thyreos-network-"));
    try {
      const worker = await loadWorker(dir);
      const { THYREOS_NETWORK: n, receiptUrl } = await import("../shared/thyreos-client/network.mjs");
      let assetReads = 0;
      const ASSETS = {
        async fetch() {
          assetReads += 1;
          return new Response(readFileSync(path.join(root, "public/index.html"), "utf8"), {
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        },
      };
      for (const value of ["unknown", "", undefined]) {
        const env = { ASSETS };
        if (value !== undefined) env.THYREOS_NETWORK = value;
        for (const route of ["/", "/api/health"]) {
          const res = await worker.default.fetch(new Request("https://app.test" + route), env);
          assert.equal(res.status, 503);
          assert.equal((await res.json()).code, "unknown_network");
        }
      }
      assert.equal(assetReads, 0);

      const res = await worker.default.fetch(new Request("https://app.test/"), { ASSETS, THYREOS_NETWORK: "testnet" });
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.equal(html.includes('<a id="receipt-link" href="' + receiptUrl() + '"'), true);
      assert.equal(html.includes("<span data-network-name>" + n.name + "</span>"), true);
      assert.equal(html.includes('id="source-chain-testnet" value="' + n.sourceChainId + '"'), true);
      assert.equal(res.headers.get("Content-Security-Policy").includes("connect-src 'self' " + n.httpBase), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SL-1: CSP script-src is self and connect-src is self plus the pinned HTTP base", async () => {
    const { SECURITY_HEADERS } = await import("../shared/thyreos-client/relay.mjs");
    const { THYREOS_NETWORK: n } = await import("../shared/thyreos-client/network.mjs");
    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    const parts = csp.split("; ");
    assert.equal(parts.find((part) => part.startsWith("script-src ")), "script-src 'self'");
    assert.equal(parts.find((part) => part.startsWith("connect-src ")), "connect-src 'self' " + n.httpBase);
    assert.equal(csp.includes("'unsafe-inline'"), false);
    assert.equal(csp.includes("'unsafe-eval'"), false);
    assert.equal(csp.includes("*"), false);
  });

  it("keeps CSP script-src strictly self and excludes cloudflareinsights", async () => {
    const { SECURITY_HEADERS } = await import("../shared/thyreos-client/relay.mjs");
    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    const scriptSrc = csp.split("; ").find((part) => part.startsWith("script-src "));
    assert.equal(scriptSrc, "script-src 'self'");
    assert.equal(scriptSrc.includes("cloudflareinsights"), false);
    assert.equal(csp.includes("'unsafe-inline'"), false);
    assert.equal(csp.includes("'unsafe-eval'"), false);
  });

  it("keeps CSP connect-src free of cloudflareinsights.com", async () => {
    const { SECURITY_HEADERS } = await import("../shared/thyreos-client/relay.mjs");
    const { CONNECT_SRC, THYREOS_NETWORK: n } = await import("../shared/thyreos-client/network.mjs");
    const csp = SECURITY_HEADERS["Content-Security-Policy"];
    const connectSrc = csp.split("; ").find((part) => part.startsWith("connect-src "));
    assert.equal(CONNECT_SRC, "'self' " + n.httpBase);
    assert.equal(connectSrc, "connect-src 'self' " + n.httpBase);
    assert.equal(connectSrc.includes("cloudflareinsights.com"), false);
    assert.equal(csp.includes("cloudflareinsights.com"), false);
  });
});
