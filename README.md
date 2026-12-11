# Aftermath

Personal Electron desktop app (pnpm monorepo on the Vite+ toolchain).

- Requirements: macOS on Apple silicon, and Xcode (not only the Command Line Tools). `vp run build`
  also builds the iOS device helper (`apps/device-helper`, Swift) with Xcode's `swift`, so a machine
  without Xcode fails the build with a message saying so. Phase 12's E2E also needs an installed iOS
  simulator runtime and `ffmpeg` (`brew install ffmpeg`).
- Install: `vp install`
- Develop: `vp run dev`
- End-to-end tests: `vp run e2e`
- Package the macOS app: commit first (a package built from a dirty tree is refused by the E2E stale guard), then `vp run package`. After a fresh install, Electron's own binary may be missing (`pnpm` skips its postinstall): run `node node_modules/electron/install.js` from `apps/desktop` once. Sign with one stable identity so macOS keeps privacy grants (Local Network) across updates: see [docs/notes/code-signing.md](docs/notes/code-signing.md) (without one, the build is signed ad hoc and warns).
