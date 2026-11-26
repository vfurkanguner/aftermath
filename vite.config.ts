import { defineConfig } from "vite-plus";

// Workspace-level Vite+ config. Formatter defaults are kept; only generated output is
// excluded, so an E2E run's artifacts can never break `vp fmt --check`.
export default defineConfig({
  fmt: {
    ignorePatterns: ["e2e/artifacts/**"],
  },
});
