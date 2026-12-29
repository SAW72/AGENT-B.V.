/**
 * Test-only ML-DSA-87 verify helper for the Python cross-language check.
 * Reads JSON from stdin. Never prints secret keys.
 */
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const vk = Buffer.from(input.vk, "hex");
const message = Buffer.from(input.message, "hex");
const signature = Buffer.from(input.signature, "hex");
const context = Buffer.from(input.context, "utf8");
const ok = ml_dsa87.verify(signature, message, vk, { context }) === true;
process.stdout.write(ok ? "true" : "false");
