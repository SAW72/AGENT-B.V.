import {
  FAUCET_DRIP_URL,
  PINNED_CHAIN_ID,
  TESTNET_HTTP_BASE,
  createThrowawayWallet,
  createThyreosClient,
  extractCommitmentFromTxPayload,
  bytesToHex,
} from "../shared/thyreos-client/index.mjs";
import {
  BASE_SEPOLIA_CHAIN_ID,
  REFUSED_SOURCE_CHAIN_IDS,
  buildAgentBvStamp,
  createAgentBvSubmitGate,
  stampCommitmentHex,
  encodeStampBody,
  parseOptionalErc8004Fields,
} from "./agentBvStamp.mjs";

const SESSION_KEY = "thyreos-abv-stamp-history";
const SAMPLE_FINGERPRINT = "22".repeat(32);

const state = {
  wallet: null,
  busy: false,
  lastReceipt: null,
  funded: false,
  anchored: false,
  lookedUp: false,
};

const els = {
  status: document.getElementById("status"),
  error: document.getElementById("error"),
  progress: document.getElementById("progress"),
  createWallet: document.getElementById("create-wallet"),
  walletBox: document.getElementById("wallet-box"),
  walletAddress: document.getElementById("wallet-address"),
  faucet: document.getElementById("faucet"),
  balance: document.getElementById("balance"),
  botId: document.getElementById("bot-id"),
  fingerprint: document.getElementById("fingerprint"),
  fillSample: document.getElementById("fill-sample"),
  sourceChain: document.getElementById("source-chain"),
  erc8004AgentId: document.getElementById("erc8004-agent-id"),
  erc8004Registry: document.getElementById("erc8004-registry"),
  chainNote: document.getElementById("chain-note"),
  anchor: document.getElementById("anchor"),
  anchorProgress: document.getElementById("anchor-progress"),
  receiptEmpty: document.getElementById("receipt-empty"),
  receipt: document.getElementById("receipt"),
  receiptTx: document.getElementById("receipt-tx"),
  receiptHeight: document.getElementById("receipt-height"),
  receiptConfirmations: document.getElementById("receipt-confirmations"),
  receiptFinality: document.getElementById("receipt-finality"),
  receiptCommitment: document.getElementById("receipt-commitment"),
  receiptErc8004: document.getElementById("receipt-erc8004"),
  receiptLink: document.getElementById("receipt-link"),
  sessionList: document.getElementById("session-list"),
  lookupTx: document.getElementById("lookup-tx"),
  lookupJson: document.getElementById("lookup-json"),
  lookupBot: document.getElementById("lookup-bot"),
  lookupFingerprint: document.getElementById("lookup-fingerprint"),
  lookup: document.getElementById("lookup"),
  lookupResult: document.getElementById("lookup-result"),
  step1: document.getElementById("step-1"),
  step2: document.getElementById("step-2"),
  step3: document.getElementById("step-3"),
  step4: document.getElementById("step-4"),
};

function rewriteUrl(url) {
  const text = String(url);
  if (text === `${TESTNET_HTTP_BASE}/v1/height` || text === "/v1/height") {
    return "/api/thyreos/height";
  }
  const balance = text.match(/\/v1\/balance\/([0-9a-fA-F]+)$/);
  if (balance) return `/api/thyreos/balance/${balance[1]}`;
  const nonce = text.match(/\/v1\/nonce\/([0-9a-fA-F]+)$/);
  if (nonce) return `/api/thyreos/nonce/${nonce[1]}`;
  const tx = text.match(/\/v1\/tx\/([0-9a-fA-F]+)$/);
  if (tx) return `/api/thyreos/tx/${tx[1]}`;
  const finality = text.match(/\/v1\/finality\/([0-9a-fA-F]+)$/);
  if (finality) return `/api/thyreos/finality/${finality[1]}`;
  if (text === FAUCET_DRIP_URL || text.endsWith("/api/drip")) {
    return "/api/faucet/drip";
  }
  return text;
}

function appFetch(input, init) {
  const url = typeof input === "string" ? input : input.url;
  return fetch(rewriteUrl(url), init);
}

const client = createThyreosClient({
  apiBase: TESTNET_HTTP_BASE,
  relayBase: "",
  faucetUrl: FAUCET_DRIP_URL,
  fetchImpl: appFetch,
});

const submitGate = createAgentBvSubmitGate();

function setError(message) {
  if (!message) {
    els.error.hidden = true;
    els.error.textContent = "";
    return;
  }
  els.error.hidden = false;
  els.error.textContent = message;
}

function setStatus(message) {
  els.status.textContent = message;
}

function friendlyError(err) {
  if (!err) return "Something went wrong.";
  if (err.friendly) return err.friendly;
  if (err.code === "mainnet_refused") {
    return "Mainnet source chains are refused. Choose Base Sepolia.";
  }
  if (err.code === "chain_mismatch") {
    return "The network chain id did not match the pinned Thyreos testnet.";
  }
  if (err.code === "network_failure") {
    return "The testnet helper could not be reached. Is the local server running?";
  }
  if (typeof err.message === "string" && /JSON|Unexpected token|Expected property name/i.test(err.message)) {
    return "Stamp preimage is not valid JSON.";
  }
  return err.message || String(err);
}

function currentProgressStep() {
  if (!state.wallet) return 1;
  if (!state.funded) return 1;
  if (!state.anchored) return 2;
  if (!state.lookedUp) return 3;
  return 4;
}

function setNextStep() {
  const step = currentProgressStep();
  const done = {
    1: Boolean(state.wallet && state.funded),
    2: Boolean(state.anchored),
    3: Boolean(state.lookedUp),
    4: Boolean(state.lookedUp),
  };
  for (const item of els.progress.querySelectorAll("li")) {
    const n = Number(item.dataset.step);
    item.classList.toggle("current", n === step);
    item.classList.toggle("done", Boolean(done[n]) && n !== step);
  }
  for (const card of [els.step1, els.step2, els.step3, els.step4]) {
    card.classList.remove("next");
  }
  const current = document.getElementById(`step-${step}`);
  if (current) current.classList.add("next");
}

function failStatus(message) {
  setStatus(message);
}

function loadHistory() {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveHistory(entry) {
  const history = loadHistory().filter((item) => item.tx !== entry.tx);
  history.unshift(entry);
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(history.slice(0, 20)));
  renderHistory();
}

function renderHistory() {
  const history = loadHistory();
  els.sessionList.innerHTML = "";
  if (history.length === 0) {
    const empty = document.createElement("li");
    empty.textContent = "No stamps anchored in this session yet.";
    els.sessionList.appendChild(empty);
    return;
  }
  for (const item of history) {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `${item.botId} : ${item.tx.slice(0, 12)}...`;
    button.addEventListener("click", () => {
      els.lookupTx.value = item.tx;
      els.lookupJson.value = JSON.stringify(item.preimage, null, 2);
      els.lookupBot.value = item.botId;
      els.lookupFingerprint.value = item.fingerprint;
    });
    li.appendChild(button);
    els.sessionList.appendChild(li);
  }
}

async function copyFrom(id) {
  const node = document.getElementById(id);
  const text = node ? node.textContent.trim() : "";
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    setStatus("Copied to the clipboard.");
  } catch {
    setStatus("Copy failed. Select the text and copy it manually.");
  }
}

async function refreshBalance() {
  if (!state.wallet) return;
  const balance = await client.getBalance(state.wallet.addressHex);
  els.balance.textContent = `${balance.amount} test tokens`;
  return balance;
}

function updateAnchorEnabled() {
  const source = Number(els.sourceChain.value);
  const refused = REFUSED_SOURCE_CHAIN_IDS.has(source);
  els.chainNote.textContent = refused
    ? "That source chain is mainnet and will be refused."
    : "Base Sepolia is the allowed test source chain.";
  els.anchor.disabled = !state.wallet || refused || state.busy;
}

async function onCreateWallet() {
  setError("");
  state.wallet = createThrowawayWallet();
  els.walletAddress.textContent = state.wallet.addressHex;
  els.walletBox.hidden = false;
  els.balance.textContent = "checking...";
  state.funded = false;
  state.anchored = false;
  state.lookedUp = false;
  setStatus("Wallet created in memory. Next: get free test tokens.");
  setNextStep();
  updateAnchorEnabled();
  try {
    const balance = await refreshBalance();
    if (balance && Number(balance.amount) > 0) {
      state.funded = true;
      setNextStep();
    }
  } catch (err) {
    els.balance.textContent = "unavailable";
    setError(friendlyError(err));
    failStatus("Wallet created, but the balance could not be checked. Retry when the network is available.");
  }
}

async function onFaucet() {
  if (!state.wallet) return;
  setError("");
  els.faucet.disabled = true;
  setStatus("Requesting free test tokens...");
  try {
    await client.requestFaucetDrip(state.wallet.addressHex);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const balance = await refreshBalance();
    if (Number(balance.amount) > 0) {
      state.funded = true;
      setStatus("Test tokens arrived. Next: fill in the stamp and anchor it.");
      setNextStep();
    } else {
      setStatus("Faucet accepted the request. Wait a moment, then check the balance again.");
    }
  } catch (err) {
    setError(friendlyError(err));
    failStatus("The faucet request did not finish. Retry after reading the error.");
  } finally {
    els.faucet.disabled = false;
  }
}

function currentStampInput() {
  const now = Math.floor(Date.now() / 1000);
  return {
    botId: els.botId.value,
    fingerprint: els.fingerprint.value,
    sourceChainId: Number(els.sourceChain.value),
    attestorHex: state.wallet.addressHex,
    issuedAt: now,
    expiresAt: now + 86400,
    sequence: 1,
    allowlistEpoch: 1,
    denied: 0,
    erc8004: parseOptionalErc8004Fields(els.erc8004AgentId.value, els.erc8004Registry.value),
  };
}

function formatErc8004Link(link) {
  if (!link) return "none";
  const agentId = link.agentId ?? link.agent_id;
  const registry = String(link.registry || "")
    .trim()
    .toLowerCase()
    .replace(/^0x/, "");
  return `agent id ${agentId}, registry 0x${registry}`;
}

async function onAnchor() {
  if (!state.wallet) {
    setError("Create a throwaway wallet first.");
    return;
  }
  setError("");
  state.busy = true;
  updateAnchorEnabled();
  els.anchorProgress.hidden = false;
  try {
    const source = Number(els.sourceChain.value);
    if (REFUSED_SOURCE_CHAIN_IDS.has(source)) {
      throw Object.assign(new Error("Mainnet source chains are refused."), {
        code: "mainnet_refused",
      });
    }
    els.anchorProgress.textContent = "Checking the pinned testnet chain...";
    setStatus("Checking the Thyreos testnet...");
    await client.getHeight();

    els.anchorProgress.textContent = "Building the off-chain stamp and 32-byte commitment...";
    const built = buildAgentBvStamp(currentStampInput());

    els.anchorProgress.textContent = "Signing the anchor in this browser...";
    setStatus("Signing locally. The secret key stays in memory.");
    const submitted = await submitGate.transport.submit(
      submitGate.network,
      `anchor-${built.commitmentHex.slice(0, 16)}`,
      { commitmentHex: built.commitmentHex },
    );
    const receipt = await client.submitZeroAmountAnchor({
      wallet: state.wallet,
      commitmentHex: submitted.receipt.commitmentHex,
    });

    els.anchorProgress.textContent = "Waiting for the transaction to land in a block...";
    const included = await client.waitForInclusion(receipt.tx, {
      timeoutMs: 90000,
      intervalMs: 1500,
    });
    const tx = included.transaction;
    const finality = included.finality;
    els.receiptEmpty.hidden = true;
    els.receipt.hidden = false;
    els.receiptTx.textContent = receipt.tx;
    els.receiptHeight.textContent = String(tx.blockHeight ?? tx.height ?? "");
    els.receiptConfirmations.textContent = String(finality.confirmations ?? tx.confirmations ?? "");
    els.receiptFinality.textContent = String(finality.label || tx.finality || tx.label || "");
    els.receiptCommitment.textContent = tx.commitment || built.commitmentHex;
    const storedLink = built.stamp.erc8004
      ? {
          agentId: built.stamp.erc8004.agentId,
          registry: bytesToHex(built.stamp.erc8004.registry),
        }
      : null;
    els.receiptErc8004.textContent = formatErc8004Link(storedLink);
    els.receiptLink.href = `https://testnet.thyreos.dev/v1/tx/${receipt.tx}`;
    state.lastReceipt = { tx: receipt.tx, commitment: built.commitmentHex, erc8004: storedLink };
    saveHistory({
      tx: receipt.tx,
      botId: els.botId.value,
      fingerprint: els.fingerprint.value.trim().toLowerCase().replace(/^0x/, ""),
      commitment: built.commitmentHex,
      preimage: {
        botId: els.botId.value,
        fingerprint: els.fingerprint.value.trim().toLowerCase().replace(/^0x/, ""),
        sourceChainId: source,
        attestorHex: state.wallet.addressHex,
        issuedAt: built.stamp.issuedAt,
        expiresAt: built.stamp.expiresAt,
        sequence: built.stamp.sequence,
        allowlistEpoch: built.stamp.allowlistEpoch,
        denied: built.stamp.denied,
        erc8004: storedLink,
        thyreosChainId: PINNED_CHAIN_ID,
      },
    });
    state.anchored = true;
    setNextStep();
    setStatus("Stamp anchored. Next: review the receipt, then look the stamp up.");
    els.anchorProgress.textContent = "Anchor included.";
  } catch (err) {
    setError(friendlyError(err));
    failStatus("Anchor did not finish. Fix the error and retry.");
    els.anchorProgress.textContent = "Anchor did not finish.";
  } finally {
    state.busy = false;
    updateAnchorEnabled();
  }
}

function preimageFromLookup() {
  const jsonText = els.lookupJson.value.trim();
  if (jsonText) {
    try {
      return JSON.parse(jsonText);
    } catch {
      throw Object.assign(new Error("Stamp preimage is not valid JSON."), {
        friendly: "Stamp preimage is not valid JSON.",
      });
    }
  }
  const botId = els.lookupBot.value.trim();
  const fingerprint = els.lookupFingerprint.value.trim();
  if (botId && fingerprint) {
    const history = loadHistory().find(
      (item) => item.botId === botId && item.fingerprint === fingerprint.replace(/^0x/, "").toLowerCase(),
    );
    if (history) return history.preimage;
    throw new Error("No session stamp matches that Bot ID and fingerprint. Paste the stamp preimage JSON.");
  }
  throw new Error("Paste a stamp preimage JSON, or enter a Bot ID and fingerprint from this session.");
}

async function onLookup() {
  setError("");
  els.lookupResult.hidden = true;
  try {
    const txHash = els.lookupTx.value.trim().toLowerCase().replace(/^0x/, "");
    if (!/^[0-9a-f]{64}$/.test(txHash)) {
      throw new Error("Enter a 64-character transaction hash.");
    }
    const tx = await client.getTransaction(txHash);
    if (!tx.included || !tx.payload) {
      els.lookupResult.hidden = false;
      els.lookupResult.className = "lookup-result bad";
      els.lookupResult.textContent = "Not found: that transaction is not included on the testnet.";
      return;
    }
    const onChain = bytesToHex(extractCommitmentFromTxPayload(tx.payload));
    const preimage = preimageFromLookup();
    const built = buildAgentBvStamp({
      botId: preimage.botId,
      fingerprint: preimage.fingerprint,
      sourceChainId: preimage.sourceChainId ?? BASE_SEPOLIA_CHAIN_ID,
      attestorHex: preimage.attestorHex || preimage.attestor,
      issuedAt: preimage.issuedAt,
      expiresAt: preimage.expiresAt,
      sequence: preimage.sequence,
      allowlistEpoch: preimage.allowlistEpoch,
      denied: preimage.denied ?? 0,
      erc8004: preimage.erc8004 ?? null,
      thyreosChainId: preimage.thyreosChainId || PINNED_CHAIN_ID,
    });
    const recomputed = stampCommitmentHex(encodeStampBody(built.stamp));
    els.lookupResult.hidden = false;
    if (recomputed === onChain) {
      els.lookupResult.className = "lookup-result ok";
      const linkText = formatErc8004Link(
        built.stamp.erc8004
          ? {
              agentId: built.stamp.erc8004.agentId,
              registry: bytesToHex(built.stamp.erc8004.registry),
            }
          : null,
      );
      els.lookupResult.textContent =
        `Verified match: the recomputed Agent BV commitment equals the on-chain 32-byte value. ERC-8004 link: ${linkText}.`;
    } else {
      els.lookupResult.className = "lookup-result bad";
      els.lookupResult.textContent = "Mismatch: the recomputed commitment does not equal the on-chain value.";
    }
    if (recomputed === onChain) {
      state.lookedUp = true;
      setNextStep();
    }
  } catch (err) {
    els.lookupResult.hidden = false;
    els.lookupResult.className = "lookup-result bad";
    els.lookupResult.textContent = friendlyError(err);
    failStatus("Lookup did not finish. Fix the error and retry.");
  }
}

els.createWallet.addEventListener("click", onCreateWallet);
els.faucet.addEventListener("click", onFaucet);
els.fillSample.addEventListener("click", () => {
  els.fingerprint.value = SAMPLE_FINGERPRINT;
  if (!els.botId.value) els.botId.value = "example-bot";
});
els.sourceChain.addEventListener("change", updateAnchorEnabled);
els.anchor.addEventListener("click", onAnchor);
els.lookup.addEventListener("click", onLookup);
for (const button of document.querySelectorAll("button.copy")) {
  button.addEventListener("click", () => copyFrom(button.dataset.copy));
}

renderHistory();
updateAnchorEnabled();
setNextStep();
