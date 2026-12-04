# Aftermath's own Test (e2e) column

`scripts/board-e2e.mjs` is the board's E2E command for the aftermath project. It runs the e2e specs a card's change can affect, against the dev build, and writes the board's `report.json`. The header of `scripts/board-e2e.mjs` describes what it does step by step.

## Set up the aftermath project (owner only: Board → Tests)

Agents never write Aftermath's database. The owner, or the main session, sets these:

| Setting                                | Value                                                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E2E command                            | `node scripts/board-e2e.mjs` (the board adds `--output <dir>`)                                                                                                                                                    |
| E2E project folder                     | empty (the worktree root)                                                                                                                                                                                         |
| App start command / App URL            | empty (the specs launch the app themselves)                                                                                                                                                                       |
| Run the test suite outside the sandbox | **on**: Electron cannot start inside the macOS sandbox (Mach `bootstrap_check_in` is denied). Only the suite leaves the sandbox; the agent's turn keeps it. The suite then runs the card's code with your rights. |
| Test run timeout (min)                 | **40**. A typical run takes 15–25 min (install, build, then the specs); the default cuts it off. The setting applies to every project.                                                                            |

## What a run needs on the machine

- Dependencies: a fresh worktree gets `pnpm install --frozen-lockfile --prefer-offline` automatically. Then `npx vp run -r build` must work; it includes the Swift device helper, so Xcode is required.
- For phase 13's test-run specs: WebKit in `e2e/fixtures/e2e-web/.browsers`. The adapter copies it from the main checkout once, before any spec runs, or installs it with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line. Before this, each test waited on an install of its own.
- The Electron binary the dev specs launch (`apps/desktop`'s `electron`). Electron 45 downloads it on first use, so a fresh worktree's parallel lanes all tried at once and most failed. The adapter copies it from the main checkout's same version once, before any spec runs (offline: a card's sandbox may block the download), or runs Electron's own `install.js` with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line.

## e2e/artifacts

A run wipes and rewrites the committed `e2e/artifacts` (~2,000 files, ~240 MB). The adapter puts the tree back afterwards, including when the run is stopped or killed:

- The adapter records what to restore in the worktree's git dir (`git rev-parse --git-path board-e2e`): the commit, plus a copy if the card had changed the tree.
- It builds the restored tree beside the live one, then swaps it in with renames.
- It deletes the record only after checking the restored tree. While a record is left, every next run repairs the tree before doing anything else.

## Tests

`node --test scripts/board-e2e/`: spec selection, the Playwright JSON → `report.json` translation, the artifacts guard (with a real SIGKILL at each restore step), the WebKit preparation and the Electron binary (present, copied, downloaded, failed).
