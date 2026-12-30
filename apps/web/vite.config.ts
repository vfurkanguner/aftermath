import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite-plus";
import { PHOSPHOR_DEFS, stripPhosphorWeightsForGlyph } from "./src/components/ui/icon-weights";
import { launchFailScript, launchScreenHtml, themeBootScript } from "./src/launch/launch-markup";
import { osWords } from "../../scripts/os-words.mjs";
import { THEME_STORAGE_KEY, THEMES } from "./src/settings/theme-list";

const DEFAULT_DEV_PORT = 5173;
/** apps/desktop/dev.mjs reads the same variable, so both sides agree on the port. */
const DEV_PORT = Number(process.env.AFTERMATH_DEV_PORT) || DEFAULT_DEV_PORT;

/** The launch screen's head script: the saved theme on `<html>` before the first paint. */
const THEME_BOOT = themeBootScript(THEME_STORAGE_KEY, THEMES) + launchFailScript();
/** Its file, beside index.html: a same-origin classic script, so the CSP stays `script-src 'self'`. */
const THEME_BOOT_FILE = "theme-boot.js";

/** Directives both modes share. The renderer only ever talks to the loopback server. */
const COMMON_CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: http://127.0.0.1:*",
  "media-src 'self' blob: http://127.0.0.1:*",
  // The bundled Inter and JetBrains Mono (public/fonts), from the app itself only.
  "font-src 'self'",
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

/**
 * The desktop launch screen (src/launch/launch-markup.ts): the theme boot script in `<head>` and
 * the mark first in `<body>`, so both are in the first HTML and paint before the app bundle loads.
 */
const launchScreen = (): Plugin => ({
  name: "aftermath-launch-screen",
  // Dev serves the boot script from memory; the build writes it next to index.html.
  configureServer(server) {
    server.middlewares.use(`/${THEME_BOOT_FILE}`, (_req, res) => {
      res.setHeader("Content-Type", "text/javascript");
      res.end(THEME_BOOT);
    });
  },
  generateBundle() {
    this.emitFile({ type: "asset", fileName: THEME_BOOT_FILE, source: THEME_BOOT });
  },
  transformIndexHtml: (html) => ({
    html: html.replace("<body>", `<body>\n    ${launchScreenHtml()}`),
    // Classic and synchronous (no `type="module"`, no defer): it runs before the body paints.
    tags: [{ tag: "script", attrs: { src: `./${THEME_BOOT_FILE}` }, injectTo: "head" }],
  }),
});

/** Only the icon weights each glyph actually draws (`src/components/ui/icon-weights.ts`) reach the bundle. */
export const phosphorWeights = (): Plugin => ({
  name: "aftermath-phosphor-weights",
  apply: "build",
  transform(code, id) {
    const match = PHOSPHOR_DEFS.exec(id);
    if (match === null) return null;
    const out = stripPhosphorWeightsForGlyph(code, match[1]!);
    if (out === null) this.warn(`phosphor weights: unexpected shape, kept all weights of ${id}`);
    return out === null ? null : { code: out, map: null };
  },
});

// `base: "./"` keeps asset URLs relative: Electron loads dist/index.html via file://.
export default defineConfig({
  base: "./",
  // What pdf.js reads (`side/artifacts/pdf-cmaps.ts` and beside it).
  assetsInclude: ["**/pdfjs-dist/**/*.{bcmap,pfb,wasm}"],
  plugins: [osWords(), react(), tailwindcss(), phosphorWeights(), launchScreen(), csp("serve", DEV_CSP), csp("build", BUILD_CSP)],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  // Onboarding's "Get Aftermath for iPhone" link, baked in at build time like the desktop's
  // `AFTERMATH_AUTH_URL` (empty: the step says to install it, with no link). Public, never a secret.
  define: { __AFTERMATH_IPHONE_APP_URL__: JSON.stringify(process.env.AFTERMATH_IPHONE_APP_URL ?? "") },
  server: { port: DEV_PORT, strictPort: true },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          minSize: 16_000,
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](?:react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: "vendor-effect", test: /node_modules[\\/](?:effect|@effect)[\\/]/, priority: 25 },
            { name: "vendor-radix", test: /node_modules[\\/](?:@radix-ui|radix-ui)[\\/]/, priority: 20 },
            { name: "vendor-icons", test: /node_modules[\\/]@phosphor-icons[\\/]/, priority: 15 },
          ],
        },
      },
    },
  },
});
