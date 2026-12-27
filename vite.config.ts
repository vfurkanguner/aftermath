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
  test: {
    // Run every workspace package with its own Vite config (`@/` alias in web, `direct-git` + 30s
    // timeout in server, build defines in desktop) while keeping Playwright `e2e/*.spec.ts` and
    // nested worktrees out of root `vp test run`.
    projects: [
      "apps/web",
      "apps/desktop",
      "packages/server",
      {
        test: {
          name: "packages",
          include: [
            "packages/contracts/src/**/*.test.ts",
            "packages/agent-*/src/**/*.test.ts",
            "packages/relay/{src,test}/**/*.test.ts",
            "infra/auth-worker/test/**/*.test.ts",
          ],
        },
      },
    ],
  },
});
