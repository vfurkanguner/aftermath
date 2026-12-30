import { readFileSync } from "node:fs";
import { defineConfig } from "vite-plus";
import { osWords } from "../../scripts/os-words.mjs";

const { version } = JSON.parse(
  readFileSync(new URL("./package.json", import.meta.url), "utf8"),
) as {
  version: string;
};

// Main is ESM (dist/main.js); the sandboxed preload must be CommonJS (dist/preload.cjs).
// Two lib builds can't share one config, so `build` runs this config once per entry.
const entry = process.env.AFTERMATH_DESKTOP_ENTRY === "preload" ? "preload" : "main";

export default defineConfig({
  // `electron dist/main.js` has no package.json at the app path, so app.getVersion() would
  // report Electron's version. The desktop version is baked in at build time instead.
  // Account sign-in (spec 2026-12-11): the auth Worker's public URL is baked in from the build's
  // `AFTERMATH_AUTH_URL` (empty: Aftermath's own, `none`: no sign-in); the runtime env wins
  // (`src/auth-url.ts`). Never a secret.
  // The build time reaches the server as AFTERMATH_BUILT_AT (`server-process.ts`): a stale build's
  // problem reports reopen no harness card whose fix merged after it was built.
  define: {
    __AFTERMATH_VERSION__: JSON.stringify(version),
    __AFTERMATH_BUILT_AT__: JSON.stringify(new Date().toISOString()),
    __AFTERMATH_AUTH_URL__:JSON.stringify(process.env.AFTERMATH_AUTH_URL ?? ""),
  },
  plugins: [osWords()],
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    emptyOutDir: entry === "main",
    minify: true,
    lib: {
      entry: { [entry]: `src/${entry}.ts` },
      formats: [entry === "preload" ? "cjs" : "es"],
    },
    rollupOptions: {
      external: ["electron"],
      output: { entryFileNames: entry === "preload" ? "[name].cjs" : "[name].js" },
    },
  },
  // `electron dist/main.js` runs from the build output: contracts is TypeScript source and
  // effect must resolve without node_modules, so both are bundled into main,
  // with what contracts itself imports (fflate).
  ssr: { noExternal: ["effect", "@aftermath/contracts", "fflate"] },
});
