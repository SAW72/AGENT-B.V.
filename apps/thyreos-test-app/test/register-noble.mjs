import { register } from "node:module";

register(new URL("./noble-hooks.mjs", import.meta.url));
register(new URL("./cloudflare-hooks.mjs", import.meta.url));
