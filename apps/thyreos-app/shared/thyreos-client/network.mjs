/**
 * The only network configuration for this app.
 * Only the Thyreos testnet is supported.
 */
export const THYREOS_NETWORKS = Object.freeze({
  testnet: Object.freeze({
    id: "testnet",
    name: "Thyreos testnet",
    networkId: 19741,
    chainId: "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6",
    httpBase: "https://testnet.thyreos.dev",
    faucetUrl: "https://faucet.thyreos.dev/api/drip",
    tcpHost: "5.222.133.241",
    tcpPort: 19741,
    sourceChainId: 84532,
    sourceChainName: "Base Sepolia",
  }),
});

export function selectThyreosNetwork(name = "testnet") {
  if (typeof name !== "string" || !Object.prototype.hasOwnProperty.call(THYREOS_NETWORKS, name)) {
    throw Object.assign(new Error("Unknown Thyreos network. The app only supports the configured testnet."), {
      code: "unknown_network",
    });
  }
  return THYREOS_NETWORKS[name];
}

const attributes = typeof document !== "undefined" && document?.documentElement?.getAttribute
  ? document.documentElement.getAttribute("data-thyreos-network")
  : null;

export const THYREOS_NETWORK = selectThyreosNetwork(attributes == null ? "testnet" : attributes);

export function receiptUrl(tx = "") {
  const base = THYREOS_NETWORK.httpBase;
  return tx ? base + "/v1/tx/" + encodeURIComponent(String(tx)) : base;
}

export const CONNECT_SRC = "'self' " + THYREOS_NETWORK.httpBase + " https://cloudflareinsights.com";

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderNetworkPage(html) {
  const name = escapeHtml(THYREOS_NETWORK.name);
  return String(html)
    .replace(/<span data-network-name>[^<]*<\/span>/g, "<span data-network-name>" + name + "</span>")

    .replace(/(<a id="receipt-link" href=")[^"]*(")/, () => '<a id="receipt-link" href="' + escapeHtml(receiptUrl()) + '"')
    .replace(/(<option id="source-chain-testnet")[^>]*>[^<]*<\/option>/, () =>
      '<option id="source-chain-testnet" value="' + escapeHtml(THYREOS_NETWORK.sourceChainId) + '" selected>' +
      escapeHtml(THYREOS_NETWORK.sourceChainName + " (" + THYREOS_NETWORK.sourceChainId + ")") + "</option>");
}
