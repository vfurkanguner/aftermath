import { defineConfig } from "vite-plus";

// Workspace-level Vite+ config. Formatter defaults are kept; only generated output is
// excluded, so an E2E run's artifacts can never break `vp fmt --check`.
export default defineConfig({
  fmt: {
    ignorePatterns: ["e2e/artifacts/**"],
  },
  // Kept (empty: oxlint's defaults) so `vp lint` stops here. Without a `lint` field it walks up and
  // loads every ancestor's Vite config, and a card worktree sits inside the project checkout
  // (`.aftermath/worktrees/<card>`): it loaded the checkout's config, bundling it into the
  // checkout's `node_modules/.vite-temp`, which the card sandbox may not write (EPERM).
  lint: {},
});
