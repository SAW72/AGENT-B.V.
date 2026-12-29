#!/usr/bin/env node
/**
 * CLI wrapper for the Agent BV batch stamp issuer.
 * Default is dry-run. Anchoring requires --anchor and an in-memory wallet.
 * Secret keys are never printed, logged, or written to the stamp store.
 */

import { access, readFile } from "node:fs/promises";
import { ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { createThyreosClient } from "../shared/thyreos-client/client.mjs";
import {
  bytesToHex,
  deriveThyreosAddress,
  hexToBytes,
  wipeWallet,
} from "../shared/thyreos-client/wallet.mjs";
import {
  issueBotStamps,
  reinstateBotStamp,
  reinstateConfirmToken,
  removeStoredDenylistEntry,
  STAMP_CONTEXT,
} from "../src/botBatchIssuer.mjs";
import { createFileStampStore } from "../src/stampFileStore.mjs";
import { assertVerifyOnly } from "../src/botIdentity.mjs";

function usage() {
  return `Usage: node scripts/issue-bot-stamps.mjs \\
  --registrations <file> \\
  --base-agent-ids <file> \\
  --bot-verifying-keys <file> \\
  --attestor-vk-hex <hex> \\
  --store <file> \\
  [--dry-run] [--anchor] [--renew] [--allow-provisional-for-test] \\
  [--denylist <file>] [--init-store] \\
  [--reinstate <profileId> --operator-confirm reinstating-<profileId>] \\
  [--remove-denylist <fingerprint> --operator-confirm removing-<fingerprint>]

Default is --dry-run. --anchor submits zero-amount Thyreos testnet anchors.
Denied bots stay denied on rerun, --renew, expiry, and the renewal window.
A missing --store file is refused unless --init-store is set, so a lost
store cannot silently reissue denied bots. An existing empty, truncated, or
unreadable store file is refused and left unchanged.
--denylist unions fingerprints into the stored denylist. Later reruns and
--renew apply the stored denylist even when --denylist is omitted. A dry run
does not write denylist entries.
Reinstatement is a separate operator action and never happens implicitly.
--remove-denylist removes one stored denylist entry and does not need
attestor secrets. It does not by itself turn a denied stamp into a valid stamp.
Attestor signing uses ATTESTOR_SECRET_KEY_HEX in process memory only.
Anchor submit uses THYREOS_ANCHOR_SECRET_KEY_HEX in process memory only.
Never pass secret keys on the command line. Never use --broadcast.`;
}

function parseArgs(argv) {
  const out = {
    dryRun: true,
    explicitDryRun: false,
    renew: false,
    allowProvisionalForTest: false,
    initStore: false,
    reinstate: null,
    removeDenylist: null,
    operatorConfirm: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--dry-run") {
      out.dryRun = true;
      out.explicitDryRun = true;
    }
    else if (arg === "--anchor") {
      out.anchor = true;
      out.dryRun = false;
    } else if (arg === "--renew") out.renew = true;
    else if (arg === "--allow-provisional-for-test") out.allowProvisionalForTest = true;
    else if (arg === "--init-store") out.initStore = true;
    else if (arg === "--reinstate") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw Object.assign(new Error("Missing value for --reinstate"), { code: "bad_args" });
      }
      out.reinstate = value;
      i += 1;
    } else if (arg === "--remove-denylist") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw Object.assign(new Error("Missing value for --remove-denylist"), { code: "bad_args" });
      }
      out.removeDenylist = value;
      i += 1;
    } else if (arg === "--operator-confirm") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw Object.assign(new Error("Missing value for --operator-confirm"), { code: "bad_args" });
      }
      out.operatorConfirm = value;
      i += 1;
    }
    else if (arg === "--broadcast") {
      throw Object.assign(new Error("Refusing --broadcast. This issuer is testnet only."), {
        code: "broadcast_refused",
      });
    } else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw Object.assign(new Error(`Missing value for ${arg}`), { code: "bad_args" });
      }
      out[key] = value;
      i += 1;
    }
  }
  return out;
}

async function readJson(path) {
  const raw = await readFile(path, "utf8");
  const parsed = JSON.parse(raw);
  assertVerifyOnly(parsed);
  return parsed;
}

function walletFromSecretHex(secretHex) {
  const secretKey = hexToBytes(secretHex);
  const publicKey = ml_dsa87.getPublicKey(secretKey);
  const address = deriveThyreosAddress(publicKey);
  return {
    publicKey,
    secretKey,
    address,
    publicKeyHex: bytesToHex(publicKey),
    addressHex: bytesToHex(address),
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (args.removeDenylist && args.reinstate) {
    throw Object.assign(new Error("Use --remove-denylist separately from --reinstate."), {
      code: "bad_args",
    });
  }

  if (args.removeDenylist) {
    if (!args.store) {
      throw Object.assign(new Error(`Missing --store\n${usage()}`), { code: "bad_args" });
    }
    let storeExists = true;
    try {
      await access(args.store);
    } catch (err) {
      if (err && err.code === "ENOENT") storeExists = false;
      else throw err;
    }
    if (!storeExists) {
      throw Object.assign(new Error("Stamp store file is missing."), { code: "stamp_store_missing" });
    }
    const store = createFileStampStore(args.store);
    const summary = await removeStoredDenylistEntry({
      store,
      fingerprintHash: args.removeDenylist,
      operatorConfirm: args.operatorConfirm,
      dryRun: args.explicitDryRun,
    });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return;
  }

  const required = ["registrations", "base-agent-ids", "bot-verifying-keys", "attestor-vk-hex", "store"];
  for (const key of required) {
    if (!args[key]) {
      throw Object.assign(new Error(`Missing --${key}\n${usage()}`), { code: "bad_args" });
    }
  }

  const registrations = await readJson(args.registrations);
  const baseAgentIds = await readJson(args["base-agent-ids"]);
  const botVerifyingKeys = await readJson(args["bot-verifying-keys"]);
  const denylist = args.denylist ? await readJson(args.denylist) : [];
  if (args.denylist && !Array.isArray(denylist)) {
    throw Object.assign(new Error("Denylist JSON must be an array of fingerprints."), {
      code: "bad_denylist",
    });
  }
  let storeExists = true;
  try {
    await access(args.store);
  } catch (err) {
    if (err && err.code === "ENOENT") storeExists = false;
    else throw err;
  }
  if (!storeExists && !args.initStore) {
    throw Object.assign(
      new Error("Stamp store file is missing. Pass --init-store to create a new store."),
      { code: "stamp_store_missing" },
    );
  }
  const store = createFileStampStore(args.store);

  if (args.reinstate && args.operatorConfirm !== reinstateConfirmToken(args.reinstate)) {
    throw Object.assign(
      new Error(`Reinstatement requires --operator-confirm ${reinstateConfirmToken(args.reinstate)}.`),
      { code: "operator_confirm_required" },
    );
  }

  const attestorSecretHex = process.env.ATTESTOR_SECRET_KEY_HEX;
  if (!attestorSecretHex) {
    throw Object.assign(new Error("ATTESTOR_SECRET_KEY_HEX must be set in the environment for signing."), {
      code: "attestor_secret_required",
    });
  }
  let attestorWallet = walletFromSecretHex(attestorSecretHex);
  const expectedVk = String(args["attestor-vk-hex"]).trim().toLowerCase().replace(/^0x/, "");
  if (attestorWallet.publicKeyHex !== expectedVk) {
    wipeWallet(attestorWallet);
    throw Object.assign(new Error("Attestor secret does not match --attestor-vk-hex."), {
      code: "attestor_mismatch",
    });
  }

  const signStamp = async (message, contextLabel) => {
    const context = new TextEncoder().encode(contextLabel || STAMP_CONTEXT);
    return ml_dsa87.sign(message, attestorWallet.secretKey, { context });
  };

  let anchorWallet = null;
  let anchorSubmitter = null;
  if (!args.dryRun) {
    const anchorSecret = process.env.THYREOS_ANCHOR_SECRET_KEY_HEX;
    if (!anchorSecret) {
      wipeWallet(attestorWallet);
      throw Object.assign(
        new Error("THYREOS_ANCHOR_SECRET_KEY_HEX must be set in the environment to anchor."),
        { code: "anchor_secret_required" },
      );
    }
    anchorWallet = walletFromSecretHex(anchorSecret);
    const client = createThyreosClient({
      relayBase: process.env.THYREOS_RELAY_BASE || "",
    });
    anchorSubmitter = {
      submitZeroAmountAnchor: ({ commitmentHex }) =>
        client.submitZeroAmountAnchor({ wallet: anchorWallet, commitmentHex }),
      getTransaction: (txHash) => client.getTransaction(txHash),
    };
  }

  try {
    const registrationList = Array.isArray(registrations) ? registrations : registrations.registrations;
    const summary = args.reinstate
      ? await reinstateBotStamp({
          profileId: args.reinstate,
          operatorConfirm: args.operatorConfirm,
          registrations: registrationList,
          baseAgentIds,
          botVerifyingKeys,
          attestorVerifyingKeyHex: expectedVk,
          signStamp,
          anchorSubmitter,
          store,
          dryRun: args.dryRun,
          allowProvisionalForTest: args.allowProvisionalForTest,
          anchorWallet,
          denylist,
        })
      : await issueBotStamps({
          registrations: registrationList,
          baseAgentIds,
          botVerifyingKeys,
          attestorVerifyingKeyHex: expectedVk,
          signStamp,
          anchorSubmitter,
          store,
          dryRun: args.dryRun,
          renew: args.renew,
          allowProvisionalForTest: args.allowProvisionalForTest,
          anchorWallet,
          denylist,
        });
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    if (summary.ok === false) process.exitCode = 1;
  } finally {
    wipeWallet(attestorWallet);
    if (anchorWallet) wipeWallet(anchorWallet);
    attestorWallet = null;
    anchorWallet = null;
  }
}

main().catch((err) => {
  process.stderr.write(`${err.code || "error"}: ${err.message}\n`);
  process.exitCode = 1;
});
