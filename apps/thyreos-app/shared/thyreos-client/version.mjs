/**
 * Shared Thyreos browser client constants.
 * Version 1.4.1. Testnet only. No application-specific logic.
 */

export const THYREOS_SHARED_LAYER_VERSION = "1.4.1";

import { THYREOS_NETWORK } from "./network.mjs";

export { THYREOS_NETWORK, THYREOS_NETWORKS, selectThyreosNetwork, receiptUrl, CONNECT_SRC } from "./network.mjs";

export const PINNED_NETWORK_ID = THYREOS_NETWORK.networkId;
export const PINNED_CHAIN_ID = THYREOS_NETWORK.chainId;

export const TESTNET_HTTP_BASE = THYREOS_NETWORK.httpBase;
export const FAUCET_DRIP_URL = THYREOS_NETWORK.faucetUrl;
export const TESTNET_TCP_HOST = THYREOS_NETWORK.tcpHost;
export const TESTNET_TCP_PORT = THYREOS_NETWORK.tcpPort;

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
export const DEFAULT_RELAY_FAUCET_RATE_LIMIT = 30;
export const DEFAULT_RELAY_SESSION_RATE_LIMIT = 60;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CONCURRENT_SESSIONS = 64;
export const DEFAULT_MAX_CONCURRENT_SESSIONS_PER_IP = 4;
export const MAX_UPSTREAM_RESPONSE_BYTES = 256 * 1024;
export const MAX_WS_MESSAGE_BYTES = 64 * 1024;
export const MAX_WS_QUEUED_MESSAGES = 4;
