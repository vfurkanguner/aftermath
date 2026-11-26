import { defineConfig } from "vite-plus";

// Main is ESM (dist/main.js); the sandboxed preload must be CommonJS (dist/preload.cjs).
// Two lib builds can't share one config, so `build` runs this config once per entry.
const entry = process.env.AFTERMATH_DESKTOP_ENTRY === "preload" ? "preload" : "main";

export default defineConfig({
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
});
