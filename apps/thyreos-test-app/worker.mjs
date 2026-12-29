/**
 * Cloudflare Worker entrypoint for the Thyreos testnet web app.
 * API routes use the shared relay. Other requests serve Static Assets.
 */

import { connect } from "cloudflare:sockets";
import {
  createThyreosRelayHandler,
  withSecurityHeaders,
} from "./shared/thyreos-client/relay.mjs";

const handleApiRequest = createThyreosRelayHandler({
  connectTcp: (address, options) => connect(address, options),
  fetchImpl: globalThis.fetch.bind(globalThis),
});

export default {
  async fetch(request, env) {
    const pathname = new URL(request.url).pathname;
    if (pathname === "/api" || pathname.startsWith("/api/")) {
      return handleApiRequest(request, env);
    }
    const resp = await env.ASSETS.fetch(request);
    return withSecurityHeaders(resp, { isApi: false });
  },
};
