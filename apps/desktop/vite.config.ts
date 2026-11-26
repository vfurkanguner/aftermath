import { readFileSync } from "node:fs";
import { defineConfig } from "vite-plus";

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
  define: { __AFTERMATH_VERSION__: JSON.stringify(version) },
  build: {
    ssr: true,
    target: "node22",
    outDir: "dist",
    emptyOutDir: entry === "main",
    minify: false,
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
  // effect must resolve without node_modules, so both are bundled into main.
  ssr: { noExternal: ["effect", "@aftermath/contracts"] },
});
