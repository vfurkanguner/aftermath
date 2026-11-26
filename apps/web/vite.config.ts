import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

// `base: "./"` keeps asset URLs relative: Electron loads dist/index.html via file://.
export default defineConfig({
  base: "./",
  // Plugins are typed against stock `vite`; vite-plus bundles its own copy of the types.
  plugins: [react(), tailwindcss()] as never,
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  server: { port: 5173, strictPort: true },
  build: { outDir: "dist", emptyOutDir: true },
});
