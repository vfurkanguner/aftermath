import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite-plus";
import { PHOSPHOR_DEFS, stripPhosphorWeights } from "./src/components/ui/icon-weights";

const DEFAULT_DEV_PORT = 5173;
/** apps/desktop/dev.mjs reads the same variable, so both sides agree on the port. */
const DEV_PORT = Number(process.env.AFTERMATH_DEV_PORT) || DEFAULT_DEV_PORT;

/** Directives both modes share. The renderer only ever talks to the loopback server. */
const COMMON_CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http://127.0.0.1:*",
  "media-src 'self' blob: http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  // HTML renders only (spec 2026-12-07): the server's `/frame/<cap>/…` route, sandboxed and opaque.
  "frame-src http://127.0.0.1:*/frame/",
];
/** The built app, loaded from file://. */
const BUILD_CSP = [...COMMON_CSP, "script-src 'self'", "connect-src ws://127.0.0.1:*"];
/**
 * Dev only: the React Refresh preamble is an inline module script, and Vite's HMR
 * client opens a WebSocket back to the dev server.
 */
const DEV_CSP = [
  ...COMMON_CSP,
  "script-src 'self' 'unsafe-inline'",
  `connect-src 'self' ws://127.0.0.1:* ws://localhost:${DEV_PORT}`,
];

/** Injects the CSP meta for one mode only, so a build never carries dev allowances. */
const csp = (apply: "serve" | "build", directives: readonly string[]): Plugin => ({
  name: `aftermath-csp-${apply}`,
  apply,
  transformIndexHtml: () => [
    {
      tag: "meta",
      attrs: { "http-equiv": "Content-Security-Policy", content: directives.join("; ") },
      injectTo: "head-prepend",
    },
  ],
});

/** Only the icon weights the app draws (`src/components/ui/icon-weights.ts`) reach the bundle. */
const phosphorWeights = (): Plugin => ({
  name: "aftermath-phosphor-weights",
  apply: "build",
  transform(code, id) {
    if (!PHOSPHOR_DEFS.test(id)) return null;
    const out = stripPhosphorWeights(code);
    if (out === null) this.warn(`phosphor weights: unexpected shape, kept all weights of ${id}`);
    return out === null ? null : { code: out, map: null };
  },
});

// `base: "./"` keeps asset URLs relative: Electron loads dist/index.html via file://.
export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss(), phosphorWeights(), csp("serve", DEV_CSP), csp("build", BUILD_CSP)],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: { port: DEV_PORT, strictPort: true },
  build: { outDir: "dist", emptyOutDir: true },
});
