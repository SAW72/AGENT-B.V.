/**
 * Shared Thyreos browser client constants.
 * Version 1.3.0. Testnet only. No application-specific logic.
 */

export const THYREOS_SHARED_LAYER_VERSION = "1.3.0";

export const PINNED_NETWORK_ID = 19741;
export const PINNED_CHAIN_ID =
  "c3ff89762ecd12ba98d671d70ba0972139f4d56d1d2de29e43618d6b6689aee6";

export const TESTNET_HTTP_BASE = "https://testnet.thyreos.dev";
export const FAUCET_DRIP_URL = "https://faucet.thyreos.dev/api/drip";
export const TESTNET_TCP_HOST = "5.222.133.241";
export const TESTNET_TCP_PORT = 19741;

export const ADDR_DOMAIN = "l1f/addr/v1";
export const TX_ID_DOMAIN = "l1f/tx-id/v1";
export const HANDSHAKE_CONTEXT = "l1f/p2p/v1";
export const ANCHOR_CONTEXT = "l1f/anchor/v1";
export const TRANSFER_CONTEXT = "l1f/tx/v1";
export const BLOCK_CONTEXT = "l1f/block-sig/v1";
export const HANDSHAKE_PREFIX = "challenge";

export const ML_DSA_87_PUBLIC_KEY_LEN = 2592;
export const ML_DSA_87_SECRET_KEY_LEN = 4896;
export const ML_DSA_87_SIGNATURE_LEN = 4627;
export const THYREOS_ADDRESS_LEN = 32;
export const ANCHOR_MESSAGE_LEN = 104;
export const HANDSHAKE_MESSAGE_LEN = 73;
export const TX_PAYLOAD_LEN = 120;
export const TRANSFER_MESSAGE_LEN = 120;

export const SESSION_PATH = "/api/thyreos/session";
export const DEFAULT_RELAY_RATE_LIMIT = 1200;
export const DEFAULT_RELAY_RATE_PERIOD_MS = 60_000;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30_000;
