/**
 * Agent BV stamp-store Worker entry. GET-only, testnet preview only.
 */
import { handleRequest } from "./src/handler.mjs";

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
