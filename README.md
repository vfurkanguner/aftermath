# Aftermath

Personal Electron desktop app (pnpm monorepo on the Vite+ toolchain).

- Install: `vp install`
- Develop: `vp run dev`
- End-to-end tests: `vp run e2e`
- Package the macOS app: commit first (a package built from a dirty tree is refused by the E2E stale guard), then `vp run package`. After a fresh install, Electron's own binary may be missing (`pnpm` skips its postinstall): run `node node_modules/electron/install.js` from `apps/desktop` once.
