# Aftermath

macOS desktop app (Electron) with an iPhone companion that runs coding agents on a kanban board.
pnpm monorepo on the Vite+ toolchain (`vp`).

## Layout

- `apps/desktop` Electron shell, `apps/web` its UI, `apps/ios` the iPhone app, `apps/device-helper` Swift
- `apps/android` the Android app (Kotlin): `core` is plain Kotlin, `app` its screens. `./gradlew :core:test :app:testDebugUnitTest`
- `packages/server` board, harness, git, sandbox, database; `packages/contracts` shared types and models
- `packages/agent-*` one adapter per coding agent; `packages/relay` and `infra/` remote access
- `e2e/` Playwright suite; `scripts/board-e2e/` the board's own test harness

Design notes, specs and plans are outside this repo, in `../aftermath-docs`.

## Commands

- Install: `vp install`. Develop: `vp run dev`.
- What you changed: `vp test run <path>`. All unit tests: `vp test run`.
- `vp run -r typecheck`, `vp lint`. `node scripts/checks.mjs --list` shows every check.
- E2E: `vp run e2e -- <spec>` for one spec. It packages the app first and is slow, so run only the
  specs your change touches. Run the whole suite or `e2e:all` only when asked.

## E2E

- Every run resets `e2e/artifacts`, whose files are tracked by git, so a partial run leaves hundreds of
  deletions in `git status`. Never commit those. When no run is active, restore them with
  `git checkout -- e2e/artifacts && git clean -fdq e2e/artifacts`.
- Several runs can overlap. Each test owns its temp HOME, data dir and ports: never use fixed ones.
- Only one device test runs at a time. Don't bypass the `device` lock.

## Working next to the board

- The app and its agents work in this checkout and commit to `main` while you do. Stage files by name,
  never `git add -A`, and leave changes you didn't make alone.
- Don't touch `.aftermath/` or card worktrees, and don't stop the running app or its processes.

## Take extra care

`.aftermath-risk.json` rates each path. The strict ones need thorough checks: the sandbox and trust rules,
`packages/server/src/db/`, `packages/server/src/kanban/`, the test harness, packaging and
self-update, and `infra/`.

## Releases

- A push to `main` deploys the auth worker or the landing page when their files changed. `v*` tags
  release the Mac app and `ios-v*` tags the iPhone app. Never push or tag without being asked.
