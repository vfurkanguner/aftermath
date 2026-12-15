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

- **A changed e2e helper** runs the tests that use what changed in it, in the specs that import it, up to the card's budget (two tiers, below).
- **A changed shared UI component** (`apps/web/src/components/ui/**`) runs the screens that render it, plus the UI audit (`phase-10-audit.spec.ts`). The screens are found like this (`renderSites`):
  - every web app file that imports the component, or a ui component that wraps it, is scanned for `<Name …>` elements;
  - the test ids on those elements select the tests that name them.

  For example, a `button.tsx` change runs about 210 of the suite's tests. A `badge.tsx` change runs 2.
- **A changed design token** (a `--name:` line in the web app's CSS) runs the UI audit.

A spec pinned by structure always runs: a changed spec, a helper's importers, a shared component's screens, the audit. Specs picked by name only fill the run up to 8 specs (`--max`). The rest are listed in the report as over the cap.

Every board test run takes this path, the "suite only" one (no test-writing turn) too: it runs the same E2E command. A true global input is still stated (`wholeSuiteReasons`): `e2e/run.mjs`, the Playwright config, global setup/teardown, or the app's boot path (the desktop main process, preload, server start and window; the server's entry, boot and HTTP entry). A helper is never global, not even `helpers/launch.ts`.

Owner decision 2026-12-13: **a card's run never runs the whole suite.** For a global input it runs its affected tests (the smoke set when nothing maps), and the report says "Not the whole suite on this card (…): the whole suite runs on main in the next batch after the merge." (`selection.deferred`). Review-requested specs (`E2E_TEST_INSTRUCTIONS`) are still added. The whole suite runs on main instead, once per batch of merges (the board's main batch, `packages/server/src/scheduled/main-batch.ts`): every merge since the last whole-suite run, at most every 60 min, or sooner when no test run is queued. It rides the project's "Nightly e2e on main" task (`E2E_NIGHTLY=1`). A red batch is bisected over its merges: probe runs at merge commits, each with `E2E_BASE=<first parent>` (this script's `--base`) and the failing specs as instructions. The "main is red" card names the merge that broke main and its card. Nothing is reverted.

The report's first note measures the run: "Ran the whole suite (N tests): …", or "Ran only the tests this change affects: N of the suite's M tests (P %) …". The notes then give each spec or test with its reason.

Owner decision 2026-12-15: **two tiers.** A card passes on its affected tests within a budget of about 15 min (`CARD_TEST_BUDGET`: 75 tests at about 12 s each; `E2E_CARD_TEST_BUDGET` overrides it). The whole suite runs on main after merges (the main batch above, one at a time), and a failure there opens or updates the "main is red" card.

- **A card never takes the whole-suite slot**, however much of the suite its change affects. Only the nightly and main's batch do.
- **Over the budget, a capped subset runs** (`capToBudget`). First come the specs the change pins by structure: a changed spec, and the users of a changed helper or shared component (the specs that import the changed modules). Specs with the most evidence come first, then the smaller ones. Then come specs picked by name only. The smoke set (`phase-1.spec.ts`) always runs whole, and its tests are reserved first. A spec that does not fit runs the first of its selected tests that fit; a serial spec runs only whole.
- **The report says why.** The note reads "Over the card's test budget: the affected tests are N (about M min) …". It lists what was not run, which the whole suite on main covers. The selection's `budget` field gives the same.

A change to `e2e/helpers/launch.ts` (which nearly every spec imports) is the case this is for. The auth URL card's change was planned at 931 tests in the whole-suite slot (about 3 h); it now runs 75. See `scripts/board-e2e/two-tiers.test.mjs`.

## Before review: the card's agent runs its affected tests (`board_run_e2e`)

2026-12-11. A card's sandbox cannot start Electron or Chromium, so its agent could not run the UI it changed. A card's implement or fix turn now has the `board_run_e2e` board tool. It asks Aftermath to run this E2E command in the card's worktree, outside the sandbox, the same way the Test stage does. The selection is therefore the same one (the worktree's changes, uncommitted ones included).

- **Offered, never required.** The agent decides when a run is worth it. The tool waits for the result and returns pass or fail, the failing tests with their messages, and the report's place: `.aftermath/e2e-precheck/` in the card's worktree (out of git; only the newest run's report is kept).
- **Same slots and limits.** It takes a test slot like any other run (at most `board.maxTestRuns`, 3 by default), the App URL key, and the whole-suite slot when the selection says whole suite (one at a time). Every process it started is closed when it ends. It is stopped, and its processes closed, if the card's run ends first.
- **Capped.** At most 2 runs per round (one implement or fix run), one at a time per card.
- **Only outside the sandbox, only for a clean change.** It needs "Run the test suite outside the sandbox" on, and a change the diff gates pass (no secret, no rule file).
- **Counted.** Each run is a line in the card's activity and counts toward the card's test time in Metrics (`testRuns[].precheck`).
- **The Test stage still runs** after review. A pre-review pass never replaces it.

## Quarantined tests

Owner decision 2026-12-09. `e2e/quarantine.json` lists known-flaky tests, filled from the flaky ledger (below). Each entry has the spec, the title, the reason, the date it was added (`since`) and a link. The link points at the "Flaky tests" card once the ledger opens one; until then it is the card that added the test. `scripts/board-e2e/quarantine.mjs` reads the list.

- **Card runs run them, apart (since 2026-12-13).** A selected quarantined test still runs, but its result is reported apart: `quarantined: true, selected: false` in the results (with `quarantineReason`), `summary.quarantined`, a note, and a `quarantine` list (every quarantined test with its reason, source, run ids and how it did here: `passed`, `failed`, `flaky` or `not-run`). The board shows that list in the card's Tests tab. A quarantined test's failure never blocks the card and is never retried or sent to the main check. (Before 2026-12-13 card runs skipped them; `applyQuarantine` is kept for that.)
- **The board adds tests by itself.** A test that failed, then passed on retry, on 2 different branches (cards) within 24 h, or that failed on main and passed when re-run there (the nightly), is quarantined in the board's database (`test_quarantine`: the reason and the run ids). The board tells every suite it runs that list in `E2E_QUARANTINE_AUTO` (JSON: `[{ spec, title, reason, since, runIds }]`), which `mergeQuarantine` adds to `e2e/quarantine.json`'s. Each such test gets one "Flaky: <spec › test>" fix card in To do (low priority, affected tests only, never the whole suite), deduplicated by the test's name. It leaves the board's list after the project's "Leave quarantine after" passes on main in a row (test settings, default 5). See `packages/server/src/kanban/flaky-quarantine.ts`.
- **The nightly runs them.** `node scripts/board-e2e.mjs --nightly --output <dir>` runs the whole suite, quarantined tests included, with no main check. Their results are reported apart: `selected: false`, `summary.quarantined`, a note and their own HTML list. A quarantined test's failure never fails the night and is never retried.
- **Release after 5 clean nights.** After each night, a quarantined test that passed adds one to its clean-run count. A failure or a flaky pass resets it to 0. A night that didn't run it leaves the count as it was. At 5 in a row the test is removed from `e2e/quarantine.json` in the checkout the run used (only its line changes), and the note asks for that change on main. The board's nightly runs in a scratch worktree that is removed afterwards, so its copy is lost: the test's count is therefore kept until the committed list no longer has it, and each clean night releases it again (never from 0). A change to `e2e/quarantine.json` in a card selects the tests it adds or removes. The counts are kept in `board-e2e-quarantine-runs.json` in the repo's git dir, shared by every worktree (`--quarantine-state <file>` to override).
- **Changing the list is a test-file change.** It sits under the repo-root `e2e/`, so a test turn's change to it is guarded like any other test file (C0-4, `isTestPath`).

The board schedules it (2026-12-10). In the Scheduled panel, **Nightly e2e** adds the project's one "Nightly e2e on main" task (owner only; default: every day at 03:00; a night missed while the Mac slept runs once on wake, within 12 h). The task has no agent turn. It runs this project's E2E command at main's head, in a clean detached worktree (`.aftermath/nightly/<projectId>`, made fresh and removed after the run). It tells the suite `E2E_NIGHTLY=1`, which this script reads as `--nightly`. It goes through the same test slots, App URL key and whole-suite slot as card runs, and it needs "Run the test suite outside the sandbox" on.

- **Skipped** when main hasn't moved since the last green run. Run now always runs.
- **Green:** main's sha is recorded as the last green. No card.
- **Red:** one To do card "main is red: <specs>" opens, or the open one is updated (never a second). It lists each failing test with its message, main's sha, the kept HTML report (`<dataDir>/test-reports/main-nightly-<runId>`, the newest 7 kept), and the merges since the last green sha. It waits in Needs you (`tests-failed`) until you start it.
- A run that stops early (time budget, harness error) records nothing and opens no card. Its error shows in the task's run history.

## What the review asks for

A review judges the diff; it never blocks on a missing e2e run (its sandbox cannot launch Electron, and this stage runs right after an approve). When a card asks for specific verification ("run X 5×"), the approving review records it as test instructions, and the board passes them to the suite as `E2E_TEST_INSTRUCTIONS` (`{"specs":["e2e/x.spec.ts"],"repeatEach":5}`). `scripts/board-e2e/instructions.mjs` adds each spec whole (within `--max`, unless the whole suite runs) and passes `--repeat-each` (at most 5). The plan counts the repeats, so the board's time limit grows with them, never past the whole suite's. So the repeat stays inside that budget: a whole-suite run is never repeated, and an affected run is repeated at most until its tests × repeats reach the suite's size. The report's notes say what was added, and what was not and why.

## Flaky tests: retried once on the branch first

Owner decision 2026-12-09. When a run fails, each failed test is first run once more on the same branch (`scripts/board-e2e/retry.mjs`, `judge.mjs`). The retry uses the same worktree and slot and a fresh Playwright process, so it gets fresh workers. It uses the same settings as the first attempt: one `suiteCommand` builds both, and only the specs, the `--grep` and the report dir differ. A failed test in a serial spec is re-run with its whole spec.

- **Passes on the retry: flaky.** The report marks it `status: "flaky"` with `flakyOnRetry` and keeps the first attempt's message. It lists it under "Flaky (passed on retry)" and in the notes. It leaves `summary.failed`, so it doesn't fail the run and doesn't spend a round.
- **Fails again: a real failure on this branch.** Only these go on to the main check below.
- **Not re-run** (the retry was cut short, wrote no report, or didn't report the test): the failure keeps counting, and its message says why.
- **Skipped on the first attempt, fails on the retry.** In a serial spec, Playwright skips the tests after a failure, and the retry runs the spec whole. A test that never ran the first time and fails on the retry counts as a failure (`failedOnRetry`), so a flaky test before it can't hide it.

The retry has its own budget inside the run's deadline. The plan reserves `RETRY_RESERVE_MS` (10 min) for every run that may retry, plus the main check's 15 min for every card run (not the nightly or a probe). The reserve is planned up front, so it applies to affected-only runs and to runs where nothing fails too: the board adds it to the run's time limit (`suiteBudgetMs`), and the tests stop starting that much before the deadline. A run that passes still ends when its tests end, but its planned slot time (the limit the board waits on) is 10 min longer even when no retry happens. The retry may use what is left after the main check's need and a 2-minute margin, so it stops before the board's own deadline and the report still gets written. With no deadline (a run by hand), it is capped at `RETRY_RESERVE_MS`. It starts only if at least 2 min would be left for it, and is stopped when its time runs out. It stays in the run's process group, so the board's stop reaches it even if this script is killed first; its own time-up lists its process tree once (`ps`, or `pgrep -P` child by child where `ps` lists nothing) and sends the SIGTERM, then the SIGKILL, to that list. A retry stopped that way keeps the e2e/artifacts record, so the next run restores the tree again. A test that only failed on the retry (skipped on the first attempt) is listed without screenshots: the retry's own are not kept. With more than 20 failures it is skipped, because that many is not flakiness. `--no-retry` turns it off.

A worker whose teardown runs out of time ("Worker teardown timeout of 30000ms exceeded", seen on a heavily loaded Mac, or when a test leaves a process that never exits) in a lane where every test passed is reported as a note, not as a test failure, so the card is not blamed. Playwright (1.65) still fails such a run (worker errors make its status "failed"), so e2e/run.mjs exits non-zero and this script ends with a harness error ("run.mjs exited 1 though no test failed (a worker's teardown timed out …)"): no round is spent, but the run does not pass either. The same error in a lane with a failing test, and every other lane error, still fails the run.

The board keeps each flaky test (spec › title, the message, the branch's sha, the date) in its append-only flaky ledger (`test_flakes`). A test that is flaky 3 or more times in 7 days opens the project's one "Flaky tests: <names>" Todo card, or is added to it while it waits in Backlog or Todo, with the evidence. The Test column's header shows how many tests were flaky in the last 7 days ("2 flaky").

A run that repeats its tests on request (`--repeat-each` from the review's instructions, above) is not retried: it is the flakiness check itself, so a failed repeat counts, and the notes say so. The repeat count is passed through the same `suiteCommand` as everything else.

## Failures already on main

A card's run can fail on tests that are already red on main. So when a card run fails (affected or whole suite; since 2026-12-14, when main's baseline turned out empty because only whole-suite runs checked and card runs are affected-only), the adapter runs only the tests that failed twice (above) again at the base's head (`--base`, default `main`), in a clean detached worktree of it (install, build, the same isolated run; `scripts/board-e2e/main-check.mjs`). A test that fails there too is **pre-existing on main**:
- the report keeps it as failed, marks it `preExistingOnMain`, and lists it under "Pre-existing on main" with main's sha;
- it does not count against the card. When every failure is main's, the run passes.
- what main's check saw (`run.mainCheck`: the sha, the tests that pass there and those that fail there the same way) becomes main's baseline on the board (`main_test_results`), so the next card that hits the same test is judged against it.

A test counts as main's only if it fails there **the same way**: the same first line of its message and the same `Locator:` line, with digits ignored. A test that fails at main for another reason (say, a timeout under load where the card's run failed an assertion) still counts against the card, and its message says how main failed. A failed test in a serial spec (`test.describe.serial`, `mode: "serial"`) is re-run with its whole spec, because its tests depend on the ones before them.

The check's worktree is named after the run's pid (`$TMPDIR/ae2e-main-<pid>-*`). A stop waits briefly for the check's running step, as it does for the suite. Then it moves the worktree aside, unregisters it and deletes it. A run that is killed partway leaves a dir behind. The next run removes it when its owner's pid is gone, and leaves a live run's check alone.

If no lane writes a report but a check beside the suite failed (the packaging externals check), the report still records that failure, plus the missing report as a failure of its own. It is not reported as a harness error.

## Checks the card's sandbox blocks

Harness 2026-12-15. A card's agent cannot build the iPhone app (`xcodebuild` cannot nest its SwiftPM sandbox, and CoreSimulatorService is unreachable) or reach Docker. So the Test stage and `board_run_e2e` run those checks outside the sandbox (`scripts/board-e2e/outside-checks.mjs`), before the tests:

| Changed                                                                                     | Check (time limit)                                      |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `apps/ios/**`                                                                               | the app builds for the simulator, `xcodebuild` (20 min) |
| `apps/ios/AftermathKit/**`                                                                  | `swift test` of AftermathKit (15 min)                   |
| `infra/cloud-host/**`, `packages/server/src/{cli,headless}/**`, the suite's bubblewrap code | `sh infra/cloud-host/smoke.sh` in Docker (30 min)       |
| `.github/workflows/*.yml`                                                                   | `actionlint`, local or its pinned Docker image (5 min)  |

Each check is one result of the report, and a failure fails the card. A check is not counted when its tool is missing on the Mac (Docker not running, no Xcode) or when the suite's own sandbox refused it. It then shows as skipped in the card's Tests tab, with the reason, and the report's notes say the change's check did not run. The board reserves the time limits up front, so the tests keep their time. A check that runs out of its limit is stopped with its whole process tree (`tree.mjs`). The smoke builds its own image tag per run (`IMAGE`, `SMOKE_NAME` and `SMOKE_VOLUME`), so parallel runs never share one. Afterwards, even after a stop, its containers, volumes (the CLI stage's `-cli` one too) and images are removed. The suite is told the smoke's run ids (`AFTERMATH_E2E_SMOKE_RUNS`), so its leftovers test looks at those names only.

Lane errors can't be re-run by name, so they always count. If the check can't run, every failure counts and the report says why. `--no-main-check` turns the check off. Open a "main is red" card for what it finds. Never add findings to `accepted.json`, and never skip a test.

## Runs at the same time

The board runs up to **3** test runs at once across every project (Board → Tests → "Test runs at once", 1–8). A suite takes no agent slot; only a test-writing turn takes one. A card waiting for a slot says "Waiting for a test slot (N running)"; one whose test-writing turn waits for an agent slot says "Waiting for an agent slot". A project whose test settings start its app (App start command + App URL) serves every card at that one URL, so its test runs go one at a time ("Waiting for the App URL (another test run uses it)"); other projects' runs, and projects with no app, do not wait for it. Runs do not clash: each is in its own card worktree (its own output dir, `e2e/artifacts`, `e2e/test-results`), and every test has its own temp HOME, data dir, Electron user-data dir, ports and Bonjour type. Runs share the Mac's CPU: the board tells each suite how many test runs hold a slot as it starts (`E2E_PARALLEL_RUNS`), and the functional lane then takes its share of the 4 workers one run uses (4 alone, 2 of two, 1 of three; `scripts/board-e2e/workers.mjs`), so three runs never start twelve Electron apps at once; the report notes it. The device lane (real simulators and emulators) is the one thing that cannot run twice: `e2e/run.mjs` takes the named lock `device` (`e2e/helpers/exclusive-lock.mjs`, under `/tmp/aftermath-e2e-locks-<uid>`, the same path for the GUI-launched app and a sandboxed shell) for it, so only another run's device lane waits; a run with no device test skips the lane without the lock. A run ended by a signal leaves its lock behind; it is stale once that process is gone (no such pid, or a pid reused by a process that started at another time) and the next run takes it over. A wait longer than `AFTERMATH_E2E_LOCK_TIMEOUT_MIN` (default 120) fails the device lane, naming the holder.

## The whole-suite slot

Owner decision 2026-12-08: at most **one** whole-suite run at a time, across every project. Right after its selection, before the install or the build, a run writes its plan (whole suite or not, how many tests of how many, the main check's reserve) to the board's `E2E_PLAN_FILE` and waits for its go (`E2E_GO_FILE`; `scripts/board-e2e/slot.mjs`). An affected-tests run gets the go at once. A whole-suite run also takes the exclusive whole-suite slot; while another holds it, it gives its test slot back and waits, and its card says "Waiting for the whole-suite slot (1 running)". Affected-test runs keep sharing the test slots, so up to 2 of them run beside one whole-suite run. When the slot frees, the earliest waiting whole-suite run goes first, before any new claim.

The go also carries:

- **Workers.** These come from the Mac's own parallelism (`os.availableParallelism()`, 2 CPUs per worker), less the workers of the suites already running. A lone run keeps 4. Beside a whole-suite run, or while one waits for the slot, an affected run takes at most 2. A whole-suite run never takes fewer than 2. Workers are fixed at the go: an affected run that got its go before any whole-suite run was running or waiting keeps its workers, so for that run's remaining time the Mac can run over its budget (e.g. 4 + 4 + 2 on a 5-worker budget). Later affected runs are capped.
- **Deadline.** It starts at the go, so the time a run waits for a slot never counts. It comes from measured history (board tests, 2026-12-08: a 42-min whole-suite run timed out at a flat 45 min). The whole suite's time is the p90 of the project's last 10 whole-suite runs at the same worker count (their `runMs` less their main check; with fewer than 3 at that count, every run scaled to it), × 1.3. A whole-suite run gets that plus the main check's 15 min, between **60 and 120 min**. Until 3 runs are measured, it gets the full 120 min. An affected run gets the set-up part plus its share of the test part, never below the owner's timeout and never above 120 min. With no history, the owner's timeout scaled by the workers stands in. The ceiling never cuts below the owner's own timeout.

The report records the slot, the workers, the queue wait and the run's own time from the go (`slot`, `workers`, `queuedMs`, `runMs`, plus `mainCheckMs` when the main check ran), and notes them. A run with no handshake env (an older board, a run by hand) does not wait.

## The time budget: stopping before the deadline

A run is no longer killed mid-test at its deadline. The adapter computes a stop time: the deadline, less the plan's reserve (the flaky retry's 10 min, and the main check's 15 min for a card run), less 3 min for the report (`scripts/board-e2e/budget.mjs`). Only the first run of the suite gets it; the retry runs inside the reserve on its own limit. It passes that to e2e as `AFTERMATH_E2E_STOP_AT`, and `e2e/playwright.config.ts` turns it into each lane's Playwright `globalTimeout`. At the stop time Playwright starts no more tests, interrupts the running ones, and still writes its report. The adapter marks that report `run.incomplete: { reason: "time-budget", notRun }`. The first note says "Incomplete: time budget". The budget's own lane error is dropped from the failures, and the main check is skipped. The adapter then exits 2 with an `ERROR board-e2e:` line. The board keeps the report and flags the card `harness-error` ("Test run: the run ran out of its time budget"). The card stays in Test and **no automatic round is spent**. After 2 such stops in a row, the "Harness: …" card opens. A stopped run still counts in the history, as a lower bound: while no newer run finished, the next limit is at least 1.3× its time (whatever the p90 says), so a budget that is too short grows until runs fit.

Nothing outside Playwright may outlast the stop time either (`e2e/helpers/stop-at.mjs`). `e2e/run.mjs` starts no lane past it, and records that lane in `lanes.json` with the time-budget reason; the adapter reads that and marks the run incomplete too. The perf lane's load gate and the device lane's wait for the device lock end at the stop time. A `--list` (run.mjs asking how many tests a lane selects) never gets a `globalTimeout`. On 2026-12-09 one did: past the stop time the listing failed, the perf lane read "unknown", and it waited at its load gate (load average 60+) until the board killed the run at its deadline. A test interrupted at the stop time counts as not run, never as a failure. `budget-playwright.test.mjs` runs this through real Playwright: a run past its stop time ends early with a report the adapter marks incomplete, and a `--list` past the stop time still answers.

Playwright has no way to let the running tests finish while starting no new ones: its only stop is `globalTimeout`, which interrupts them. Doing better would mean a shared fixture in every spec (they import `test` from `@playwright/test` directly), so the stop interrupts the tests under way and lists them as not run.

## Merge checks

`affected-unit-tests` and `affected-e2e-tests` (this script against the merge's base) are the merge queue's affected forms. A configured `npx vp test` / `npx vp run -r test` or `vp run e2e` / `pnpm e2e` / `node e2e/run.mjs` runs as its affected form only when that covers the merge (every changed file inside a package; the tree has this script); otherwise it runs as configured, under its own label. Any other command (`npm test`, jest) runs as written.

## What a run needs on the machine

- Dependencies: a fresh worktree gets `pnpm install --frozen-lockfile --prefer-offline` automatically. Then `npx vp run -r build` must work; it includes the Swift device helper, so Xcode is required.
- For phase 13's test-run specs: WebKit in `e2e/fixtures/e2e-web/.browsers`. The adapter copies it from the main checkout once, before any spec runs, or installs it with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line. Before this, each test waited on an install of its own.
- For phase 14's sign-in specs (and every spec that uses the capture browser): Playwright's headless Chromium shell in `e2e/.browsers`. That folder is git-ignored, so a card worktree never has it. The adapter copies it from the main checkout before it selects tests. If neither has it, those specs are skipped ("needs the capture browser in e2e/.browsers"). Install it once in the main checkout with `PLAYWRIGHT_BROWSERS_PATH=e2e/.browsers pnpm exec playwright install chromium-headless-shell`.
- The Electron binary the dev specs launch (`apps/desktop`'s `electron`). Electron 45 downloads it on first use, so a fresh worktree's parallel lanes all tried at once and most failed. The adapter copies it from the main checkout's same version once, before any spec runs (offline: a card's sandbox may block the download), or runs Electron's own `install.js` with a 10-minute limit. If neither works, the run ends at once with an `ERROR board-e2e:` line.

## e2e/artifacts

A run wipes and rewrites the committed `e2e/artifacts` (~2,000 files, ~240 MB). The adapter puts the tree back afterwards, including when the run is stopped or killed:

- The adapter records what to restore in the worktree's git dir (`git rev-parse --git-path board-e2e`): the commit, plus a copy if the card had changed the tree.
- It builds the restored tree beside the live one, then swaps it in with renames.
- It deletes the record only after checking the restored tree. While a record is left, every next run repairs the tree before doing anything else.

## Measuring the wait

`node scripts/board-test-wait.mjs [--since <ISO>] [--until <ISO>] [--runs]` reads the app's database (read only) and prints how long approved cards waited for their test run to start (from the approving review's end; median, p90, longest). Run it over a busy window before this change and one after; the database keeps both.

## Tests

`node --test scripts/board-e2e/`: test selection, the Playwright JSON → `report.json` translation, the artifacts guard (with a real SIGKILL at each restore step), the WebKit preparation, the Electron binary (present, copied, downloaded, failed), the exclusive lock and the whole-suite reasons (`parallel.test.mjs`), the main-head check's plan and report marks (`main-check.test.mjs`), the flaky retry with a fake suite (flaky, failed twice and this change's, failed twice and main's, the deadline; `retry.test.mjs`), the time budget's stop time and incomplete report (`budget.test.mjs`, and through real Playwright in `budget-playwright.test.mjs`), the iOS simulator rig's per-checkout DerivedData, `.xctestrun` pick and stale-log sweep (`ios-devices.test.mjs`), the quarantine (run apart in card runs and the nightly, the board's automatic list merged in, released after 5 clean nights, the checked-in list valid) and the narrower selection (a `components/ui/button.tsx` change → its screens plus the audit; a helper → its importers; global inputs → the whole suite; the 60 % note) (`quarantine.test.mjs`).
