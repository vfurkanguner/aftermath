import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { GUEST_ASSETS_PATH } from "../../packages/contracts/src/guest";
import { defineConfig, type Plugin } from "vite-plus";
import { osWords } from "../../scripts/os-words.mjs";
import { phosphorWeights } from "./vite.config";

/*
 * The guest's page (`src/guest/`): what a chat's guest link opens in someone's browser. A build of
 * its own, written inside the app's (`dist/guest`), because the server hands this folder to anyone
 * who can reach it: it holds the guest's page and nothing of the app. Run after the app's build,
 * which empties `dist`.
 */
const src = (path: string): string => fileURLToPath(new URL(`./src/${path}`, import.meta.url));

/** The app modules the shared markdown reaches for (terminal, editor, renders, path lookups): a guest has none. */
const SEAMS = new Set(["dock/panel-openers.ts", "frames/html-render.tsx", "markdown/local-lookups.ts", "side/editor/open-later.ts"].map(src));
const guestSeams: Plugin = {
  name: "aftermath-guest-seams",
  enforce: "pre",
  async resolveId(id, importer, options) {
    const found = await this.resolve(id, importer, { ...options, skipSelf: true });
    return found !== null && SEAMS.has(found.id) ? src("guest/app-seams.ts") : null;
  },
};
/** The app's data layer (its socket, stores and shell) must not get in by a new import: the build fails instead. */
const APP_ONLY = ["data/connection.ts", "data/store.ts", "dock/dock-store.ts"].map(src);
const noAppCode: Plugin = {
  name: "aftermath-guest-no-app-code",
  generateBundle() {
    const inside = APP_ONLY.filter((id) => this.getModuleInfo(id) !== null);
    if (inside.length > 0) this.error(`the guest's page imports app-only code: ${inside.join(", ")}`);
  },
};

export default defineConfig({
  base: `${GUEST_ASSETS_PATH}/`,
  plugins: [osWords(), guestSeams, react(), tailwindcss(), phosphorWeights(), noAppCode],
  resolve: { alias: { "@": src("").replace(/\/$/, "") } },
  build: {
    outDir: "dist/guest",
    emptyOutDir: true,
    // The fonts are the app's own copies in `dist/fonts` (the server maps them).
    copyPublicDir: false,
    rolldownOptions: { input: fileURLToPath(new URL("./guest.html", import.meta.url)) },
  },
});
