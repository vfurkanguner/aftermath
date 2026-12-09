# Aftermath's own Test (e2e) column

`scripts/board-e2e.mjs` is the board's E2E command for the aftermath project. It runs the e2e tests a card's change can affect (single `test(…)` blocks, passed to `e2e/run.mjs` as a `--grep`; a spec runs whole only when it must), against the dev build, and writes the board's `report.json`. The header of `scripts/board-e2e.mjs` describes what it does step by step.

## Set up the aftermath project (owner only: Board → Tests)

Agents never write Aftermath's database. The owner, or the main session, sets these:

| Setting                                | Value                                                                                                                                                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E2E command                            | `node scripts/board-e2e.mjs` (the board adds `--output <dir>`)                                                                                                                                                    |
| E2E project folder                     | empty (the worktree root)                                                                                                                                                                                         |
| App start command / App URL            | empty (the specs launch the app themselves)                                                                                                                                                                       |
| Run the test suite outside the sandbox | **on**: Electron cannot start inside the macOS sandbox (Mach `bootstrap_check_in` is denied). Only the suite leaves the sandbox; the agent's turn keeps it. The suite then runs the card's code with your rights. |
| Test-writing turn                      | **Skip it when the change already has e2e tests** (the default): a card whose diff touches an `e2e/*.spec.ts` goes straight to the suite. The card's activity says which path a run took. Needs the suite outside the sandbox (above). |
| Test run timeout (min)                 | **40**. A typical run takes 15–25 min (install, build, then the specs); the default cuts it off. The setting applies to every project.                                                                            |

## How tests are selected

`scripts/board-e2e/select.mjs` maps the change to tests: a changed spec runs the tests its diff touches; a source file's test ids, exported names and changed copy strings select the tests that name them (directly or through the spec's own helper functions). A name used by a hook, a serial spec, or a changed helper runs the spec whole. A name that more than 3 specs use, or that a shared `e2e/helpers/*` file uses, is too common and never selects on its own. Nothing maps: the smoke set (`phase-1.spec.ts`). `node scripts/board-e2e.mjs --dry-run` prints the selection, each test with why.

Owner decision 2026-12-09: affected tests only; the whole suite is the nightly's.

- **A changed e2e helper** runs the specs that import it (whole), however many there are.
- **A changed shared UI component** (`apps/web/src/components/ui/**`) runs the screens that render it, plus the UI audit (`phase-10-audit.spec.ts`). The screens are found like this (`renderSites`):
  - every web app file that imports the component, or a ui component that wraps it, is scanned for `<Name …>` elements;
  - the test ids on those elements select the tests that name them.

  For example, a `button.tsx` change runs about 210 of the suite's tests. A `badge.tsx` change runs 2.
- **A changed design token** (a `--name:` line in the web app's CSS) runs the UI audit.

A spec pinned by structure always runs: a changed spec, a helper's importers, a shared component's screens, the audit. Specs picked by name only fill the run up to 8 specs (`--max`). The rest are listed in the report as over the cap.

Every board test run takes this path, the "suite only" one (no test-writing turn) too: it runs the same E2E command. The whole suite runs only for a true global input, and the selection states it (`wholeSuiteReasons`): `e2e/run.mjs`, the Playwright config, global setup/teardown, or the app's boot path (the desktop main process, preload, server start and window; the server's entry, boot and HTTP entry). A helper is never global, not even `helpers/launch.ts`.

The report's first note measures the run: "Ran the whole suite (N tests): …", or "Ran only the tests this change affects: N of the suite's M tests (P %) …". The notes then give each spec or test with its reason. A selection over 60 % of the suite runs as selected, and the report says so. It also takes the whole-suite slot, because it loads the Mac like a whole run.

## Quarantined tests

Owner decision 2026-12-09. `e2e/quarantine.json` lists known-flaky tests, filled from the flaky ledger (below). Each entry has the spec, the title, the reason, the date it was added (`since`) and a link. The link points at the "Flaky tests" card once the ledger opens one; until then it is the card that added the test. `scripts/board-e2e/quarantine.mjs` reads the list.

- **Card runs skip them.** A spec run by test drops them from its list. A spec run whole gets a `--grep-invert` that is pinned to the spec and the exact title. The report lists them as "quarantined (not run)": in a note, in the results with `quarantined: true, selected: false`, and in the HTML report.
- **The nightly runs them.** `node scripts/board-e2e.mjs --nightly --output <dir>` runs the whole suite, quarantined tests included, with no main check. Their results are reported apart: `selected: false`, `summary.quarantined`, a note and their own HTML list. A quarantined test's failure never fails the night and is never retried.
- **Release after 5 clean nights.** After each night, a quarantined test that passed adds one to its clean-run count. A failure or a flaky pass resets it to 0. A night that didn't run it leaves the count as it was. At 5 in a row the test is removed from `e2e/quarantine.json` (only its line changes; commit it). The counts are kept in `board-e2e-quarantine-runs.json` in the repo's git dir, shared by every worktree (`--quarantine-state <file>` to override).
- **Changing the list is a test-file change.** It sits under the repo-root `e2e/`, so a test turn's change to it is guarded like any other test file (C0-4, `isTestPath`).

The nightly's scheduling, and opening a card when it is red, is the "Nightly" card's job.

## What the review asks for

A review judges the diff; it never blocks on a missing e2e run (its sandbox cannot launch Electron, and this stage runs right after an approve). When a card asks for specific verification ("run X 5×"), the approving review records it as test instructions, and the board passes them to the suite as `E2E_TEST_INSTRUCTIONS` (`{"specs":["e2e/x.spec.ts"],"repeatEach":5}`). `scripts/board-e2e/instructions.mjs` adds each spec whole (within `--max`, unless the whole suite runs) and passes `--repeat-each` (at most 5). The plan counts the repeats, so the board's time limit grows with them, never past the whole suite's. So the repeat stays inside that budget: a whole-suite run is never repeated, and an affected run is repeated at most until its tests × repeats reach the suite's size. The report's notes say what was added, and what was not and why.

## Flaky tests: retried once on the branch first

Owner decision 2026-12-09. When a run fails, each failed test is first run once more on the same branch (`scripts/board-e2e/retry.mjs`, `judge.mjs`). The retry uses the same worktree and slot and a fresh Playwright process, so it gets fresh workers. It uses the same settings as the first attempt: one `suiteCommand` builds both, and only the specs, the `--grep` and the report dir differ. A failed test in a serial spec is re-run with its whole spec.

- **Passes on the retry: flaky.** The report marks it `status: "flaky"` with `flakyOnRetry` and keeps the first attempt's message. It lists it under "Flaky (passed on retry)" and in the notes. It leaves `summary.failed`, so it doesn't fail the run and doesn't spend a round.
- **Fails again: a real failure on this branch.** Only these go on to the main check below.
- **Not re-run** (the retry was cut short, wrote no report, or didn't report the test): the failure keeps counting, and its message says why.
- **Skipped on the first attempt, fails on the retry.** In a serial spec, Playwright skips the tests after a failure, and the retry runs the spec whole. A test that never ran the first time and fails on the retry counts as a failure (`failedOnRetry`), so a flaky test before it can't hide it.

The retry has its own budget inside the run's deadline. The plan reserves `RETRY_RESERVE_MS` (10 min) for every run, plus the main check's 15 min for a whole-suite run. The retry may use what is left after the main check's need and a 2-minute margin, so it stops before the board's own deadline and the report still gets written. It starts only if at least 2 min would be left for it, and is stopped when its time runs out. It stays in the run's process group, so the board's stop reaches it even if this script is killed first; its own time-up stops its process tree by pid. With more than 20 failures it is skipped, because that many is not flakiness. `--no-retry` turns it off.

A worker whose teardown runs out of time ("Worker teardown timeout of 30000ms exceeded", seen on a heavily loaded Mac) in a lane where every test passed is reported as a note, not a failure. Playwright itself passes such a run (exit 0). The same error in a lane with a failing test, and every other lane error, still fails the run.

The board keeps each flaky test (spec › title, the message, the branch's sha, the date) in its append-only flaky ledger (`test_flakes`). A test that is flaky 3 or more times in 7 days opens the project's one "Flaky tests: <names>" Todo card, or is added to it while it waits in Backlog or Todo, with the evidence. The Test column's header shows how many tests were flaky in the last 7 days ("2 flaky").

A run that repeats its tests on request (`--repeat-each` from the review's instructions, above) is not retried: it is the flakiness check itself, so a failed repeat counts, and the notes say so. The repeat count is passed through the same `suiteCommand` as everything else.

## Failures already on main

A card whose change runs the whole suite (the harness, the boot path) inherits main's failures in specs that main's own affected-only runs never selected. So when a whole-suite run fails, the adapter runs only the tests that failed twice (above) again at the base's head (`--base`, default `main`), in a clean detached worktree of it (install, build, the same isolated run; `scripts/board-e2e/main-check.mjs`). A test that fails there too is **pre-existing on main**:
- the report keeps it as failed, marks it `preExistingOnMain`, and lists it under "Pre-existing on main" with main's sha;
- it does not count against the card. When every failure is main's, the run passes.

A test counts as main's only if it fails there **the same way**: the same first line of its message and the same `Locator:` line, with digits ignored. A test that fails at main for another reason (say, a timeout under load where the card's run failed an assertion) still counts against the card, and its message says how main failed. A failed test in a serial spec (`test.describe.serial`, `mode: "serial"`) is re-run with its whole spec, because its tests depend on the ones before them.

The check's worktree is named after the run's pid (`$TMPDIR/ae2e-main-<pid>-*`). A stop waits briefly for the check's running step, as it does for the suite. Then it moves the worktree aside, unregisters it and deletes it. A run that is killed partway leaves a dir behind. The next run removes it when its owner's pid is gone, and leaves a live run's check alone.

If no lane writes a report but a check beside the suite failed (the packaging externals check), the report still records that failure, plus the missing report as a failure of its own. It is not reported as a harness error.

Lane errors can't be re-run by name, so they always count. If the check can't run, every failure counts and the report says why. `--no-main-check` turns the check off. Open a "main is red" card for what it finds. Never add findings to `accepted.json`, and never skip a test.

## Runs at the same time

The board runs up to **3** test runs at once across every project (Board → Tests → "Test runs at once", 1–8). A suite takes no agent slot; only a test-writing turn takes one. A card waiting for a slot says "Waiting for a test slot (N running)"; one whose test-writing turn waits for an agent slot says "Waiting for an agent slot". A project whose test settings start its app (App start command + App URL) serves every card at that one URL, so its test runs go one at a time ("Waiting for the App URL (another test run uses it)"); other projects' runs, and projects with no app, do not wait for it. Runs do not clash: each is in its own card worktree (its own output dir, `e2e/artifacts`, `e2e/test-results`), and every test has its own temp HOME, data dir, Electron user-data dir, ports and Bonjour type. Runs share the Mac's CPU: the board tells each suite how many test runs hold a slot as it starts (`E2E_PARALLEL_RUNS`), and the functional lane then takes its share of the 4 workers one run uses (4 alone, 2 of two, 1 of three; `scripts/board-e2e/workers.mjs`), so three runs never start twelve Electron apps at once; the report notes it. The device lane (real simulators and emulators) is the one thing that cannot run twice: `e2e/run.mjs` takes the named lock `device` (`e2e/helpers/exclusive-lock.mjs`, under `$TMPDIR/aftermath-e2e-locks`) for it, so only another run's device lane waits; a run with no device test skips the lane without the lock. A run ended by a signal leaves its lock behind; it is stale once that process is gone (no such pid, or a pid reused by a process that started at another time) and the next run takes it over. A wait longer than `AFTERMATH_E2E_LOCK_TIMEOUT_MIN` (default 120) fails the device lane, naming the holder.

## The whole-suite slot

Owner decision 2026-12-08: at most **one** whole-suite run at a time, across every project. Right after its selection, before the install or the build, a run writes its plan (whole suite or not, how many tests of how many, the main check's reserve) to the board's `E2E_PLAN_FILE` and waits for its go (`E2E_GO_FILE`; `scripts/board-e2e/slot.mjs`). An affected-tests run gets the go at once. A whole-suite run also takes the exclusive whole-suite slot; while another holds it, it gives its test slot back and waits, and its card says "Waiting for the whole-suite slot (1 running)". Affected-test runs keep sharing the test slots, so up to 2 of them run beside one whole-suite run. When the slot frees, the earliest waiting whole-suite run goes first, before any new claim.

The go also carries:

- **Workers.** These come from the Mac's own parallelism (`os.availableParallelism()`, 2 CPUs per worker), less the workers of the suites already running. A lone run keeps 4. Beside a whole-suite run, an affected run takes at most 2. A whole-suite run never takes fewer than 2.
- **Deadline.** It starts at the go, so the time a run waits for a slot never counts. The time limit is never below the owner's timeout. It grows with the selection's share of the suite and with fewer workers. A whole-suite run gets the main check's 15 min added up front.

The report records the slot, the workers and the queue wait (`slot`, `workers`, `queuedMs`), and notes them. A run with no handshake env (an older board, a run by hand) does not wait.

## Merge checks

`affected-unit-tests` and `affected-e2e-tests` (this script against the merge's base) are the merge queue's affected forms. A configured `npx vp test` / `npx vp run -r test` or `vp run e2e` / `pnpm e2e` / `node e2e/run.mjs` runs as its affected form only when that covers the merge (every changed file inside a package; the tree has this script); otherwise it runs as configured, under its own label. Any other command (`npm test`, jest) runs as written.

## What a run needs on the machine

- Dependencies: a fresh worktree gets `pnpm install --frozen-lockfile --prefer-offline` automatically. Then `npx vp run -r build` must work; it includes the Swift device helper, so Xcode is required.
- For phase 13's test-run specs: WebKit in `e2e/fixtures/e2e-web/.browsers`. The adapter copies it from the main checkout once, before any spec runs, or installs it with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line. Before this, each test waited on an install of its own.
- The Electron binary the dev specs launch (`apps/desktop`'s `electron`). Electron 45 downloads it on first use, so a fresh worktree's parallel lanes all tried at once and most failed. The adapter copies it from the main checkout's same version once, before any spec runs (offline: a card's sandbox may block the download), or runs Electron's own `install.js` with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line.

## e2e/artifacts

A run wipes and rewrites the committed `e2e/artifacts` (~2,000 files, ~240 MB). The adapter puts the tree back afterwards, including when the run is stopped or killed:

- The adapter records what to restore in the worktree's git dir (`git rev-parse --git-path board-e2e`): the commit, plus a copy if the card had changed the tree.
- It builds the restored tree beside the live one, then swaps it in with renames.
- It deletes the record only after checking the restored tree. While a record is left, every next run repairs the tree before doing anything else.

## Measuring the wait

`node scripts/board-test-wait.mjs [--since <ISO>] [--until <ISO>] [--runs]` reads the app's database (read only) and prints how long approved cards waited for their test run to start (from the approving review's end; median, p90, longest). Run it over a busy window before this change and one after; the database keeps both.

## Tests

`node --test scripts/board-e2e/`: test selection, the Playwright JSON → `report.json` translation, the artifacts guard (with a real SIGKILL at each restore step), the WebKit preparation, the Electron binary (present, copied, downloaded, failed), the exclusive lock and the whole-suite reasons (`parallel.test.mjs`), the main-head check's plan and report marks (`main-check.test.mjs`), the flaky retry with a fake suite (flaky, failed twice and this change's, failed twice and main's, the deadline; `retry.test.mjs`), the iOS simulator rig's per-checkout DerivedData, `.xctestrun` pick and stale-log sweep (`ios-devices.test.mjs`), the quarantine (skipped in card runs, run apart in the nightly, released after 5 clean nights, the checked-in list valid) and the narrower selection (a `components/ui/button.tsx` change → its screens plus the audit; a helper → its importers; global inputs → the whole suite; the 60 % note) (`quarantine.test.mjs`).
