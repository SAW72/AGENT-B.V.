import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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


it("serves the privacy notice and links to it from the home page footer", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "thyreos-privacy-"));
  try {
    const worker = await loadWorker(dir);
    const ASSETS = {
      async fetch(request) {
        let pathname = new URL(request.url).pathname;
        if (pathname.endsWith("/")) pathname += "index.html";
        const file = path.join(root, "public", pathname);
        if (!existsSync(file) || !statSync(file).isFile()) return new Response("Not found", { status: 404 });
        const type = file.endsWith(".html") ? "text/html; charset=utf-8" : "application/octet-stream";
        return new Response(readFileSync(file), { headers: { "content-type": type } });
      },
    };
    const env = { ASSETS, THYREOS_NETWORK: "testnet" };
    const home = await worker.default.fetch(new Request("https://app.test/"), env);
    assert.equal(home.status, 200);
    const footer = (await home.text()).match(/<footer\b[^>]*>([\s\S]*?)<\/footer>/);
    assert.ok(footer);
    const link = footer[1].match(/<a href="(\/legal\/privacy\/)">Privacy<\/a>/);
    assert.ok(link, "home page footer must link to the privacy notice");

    const response = await worker.default.fetch(new Request(new URL(link[1], "https://app.test")), env);
    assert.equal(response.status, 200);
    const page = await response.text();
    const markdown = readFileSync(path.join(root, "../../PRIVACY.md"), "utf8");
    for (const line of markdown.split("\n")) {
      const heading = line.match(/^#{1,6} (.+)$/);
      if (heading) assert.ok(page.includes(">" + heading[1] + "</h"), heading[1]);
    }
    assert.ok(page.includes('href="mailto:hello@stewardoftheking.com"'));
    assert.equal(/<script\b|<style\b|\sstyle=/i.test(page), false);
    assert.ok(response.headers.get("Content-Security-Policy"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
