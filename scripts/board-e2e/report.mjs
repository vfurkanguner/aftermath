// Playwright's JSON report (one per lane of e2e/run.mjs) → the board's `report.json`: the part of
// e2e's `report-1` document Aftermath reads (packages/server/src/kanban/test-run.ts,
// `ReportDocument`):
//
//   { schemaVersion, run: { durationMs, results: [{ titlePath, file, selected?, status, durationMs?,
//     attempts:[{ error?: { message }, artifacts?: [{ kind, path }] }] }],
//     summary: { selected, passed, failed, flaky } } }
//
// Statuses the board counts as failing: `failed`, `timed-out`. A screenshot artifact's `path` is
// relative to `<output>/results/`, where the adapter copies it (the board keeps only files there).
// Pure: the caller copies the screenshots this returns and writes the files.

export const SCHEMA_VERSION = "report-1";
/** The board keeps screenshots only from here, relative to `--output`. */
export const RESULTS_DIR = "results";

const ANSI = /\u001b\[[0-9;]*m/g;
const plain = (text) => String(text ?? "").replace(ANSI, "");

/** Every spec of a Playwright suite tree, with the describe titles above it (file suites excluded). */
function* specsOf(suite, titles) {
  for (const spec of suite.specs ?? []) yield { spec, titles };
  for (const child of suite.suites ?? []) yield* specsOf(child, [...titles, child.title]);
}

const FAILED_ATTEMPT = new Set(["failed", "timedOut"]);

/**
 * The result that decides a test's outcome: its last, unless that one was interrupted after an
 * earlier attempt failed (a retry cut by the stop time): then that failure, so an interrupt never
 * hides a real failure (review of 2026-12-10).
 */
export function decidingResultOf(test) {
  const results = test.results ?? [];
  const last = results.at(-1);
  if (last?.status !== "interrupted") return last;
  return results.findLast((r) => FAILED_ATTEMPT.has(r?.status)) ?? last;
}

/** A Playwright test's outcome as a `report-1` status. */
function statusOf(test) {
  const last = decidingResultOf(test);
  // Interrupted (the run's time budget ran out under it, or a stop) with no failed attempt before
  // it: it did not finish, so it is neither a pass nor a failure of the card's; it did not run.
  if (last?.status === "interrupted") return "skipped";
  if (test.results?.at(-1)?.status === "interrupted") {
    return last.status === "timedOut" ? "timed-out" : "failed";
  }
  switch (test.status) {
    case "expected":
      return "passed";
    case "flaky":
      return "flaky";
    case "skipped":
      return "skipped";
    default:
      return last?.status === "timedOut" ? "timed-out" : "failed";
  }
}

const IMAGE = /^image\/(png|jpe?g|webp)$/;

/** The failure screenshot of a result: an image attachment on disk, `screenshot` first. */
function screenshotOf(result) {
  const images = (result?.attachments ?? []).filter(
    (a) => typeof a.path === "string" && IMAGE.test(a.contentType ?? ""),
  );
  return (images.find((a) => a.name === "screenshot") ?? images[0])?.path ?? null;
}

/**
 * Harness 2026-12-15 (review): a flaky card runs e2e/run.mjs twice (its selection, then its test
 * repeated), and the second run's setup wipes e2e/artifacts and e2e/test-results. The first run's
 * screenshots (`copies`' sources, from `toReportDocument` of its lanes) are copied into `dir`
 * first; the report then reads each from its stash. Returns source → stash; one that cannot be
 * copied is left out (the report drops its screenshot, as before).
 * @param {Array<{from: string}>} copies
 * @param {string} dir
 * @param {{ copy: (from: string, to: string) => void, mkdir: (dir: string) => void }} fs
 */
export function stashScreenshots(copies, dir, fs) {
  const stashed = new Map();
  if (copies.length === 0) return stashed;
  fs.mkdir(dir);
  for (const c of copies) {
    if (stashed.has(c.from)) continue;
    const to = `${dir}/${stashed.size}${extensionOf(c.from)}`;
    try {
      fs.copy(c.from, to);
      stashed.set(c.from, to);
    } catch {
      // Gone already: not stashed.
    }
  }
  return stashed;
}

const extensionOf = (path) => {
  const m = /\.(png|jpe?g|webp)$/i.exec(path);
  return m === null ? ".png" : `.${m[1].toLowerCase()}`;
};

/** Playwright's "Worker teardown timeout of 30000ms exceeded." (after the worker's tests ended). */
const TEARDOWN_TIMEOUT = /^Worker teardown timeout of \d+ms exceeded\./;
export const isTeardownTimeout = (message) => TEARDOWN_TIMEOUT.test(String(message).trim());
/** The note for one: its first line, and the tests the worker ran (all passed). */
const teardownNote = (message) => {
  const lines = String(message)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const tests = lines.filter((l) => /\.spec\.ts:\d+:\d+ › /.test(l)).map((l) => l.split(" › ").slice(1).join(" › "));
  return `${lines[0]} Not counted as a test failure: every test of the lane passed (${tests.length > 0 ? tests.join(", ") : "the worker's tests"}); the machine was likely overloaded, or a process the tests started never exited. Playwright still exits non-zero for it, so a run with no other failure ends as a harness error, not a pass.`;
};

/**
 * @param {Array<{lane: string, report: any}>} lanes Playwright JSON reports, in lane order
 * @param {object} [extra]
 * @param {Array<{name: string, reason: string}>} [extra.skipped] specs not run, and why
 * @param {Array<{spec: string, title: string, reason: string, since: string}>} [extra.quarantined]
 *   known-flaky tests the run left out (quarantine.mjs)
 * @param {string[]} [extra.notes] shown in the report
 * @param {Array<object>} [extra.checks] `report-1` results of checks run beside the suite (the
 *   packaging externals check): counted like tests, so a failed one fails the run
 * @param {(file: string, title: string) => string|null} [extra.screenshotOf] a failing test's own screenshot
 *   (absolute path) when Playwright attached none: the suite's specs save theirs themselves
 * @returns {{ doc: object, copies: Array<{from: string, to: string}> }} `to` relative to `results/`
 */
export function toReportDocument(
  lanes,
  { skipped = [], quarantined = [], notes = [], checks = [], screenshotOf: ownShot = () => null } = {},
) {
  const results = [];
  const copies = [];
  const summary = { selected: 0, passed: 0, failed: 0, flaky: 0 };
  let durationMs = 0;
  for (const check of checks) {
    results.push(check);
    // A check that could not run here (scripts/board-e2e/outside-checks.mjs): listed, not counted.
    if (check.status === "skipped") continue;
    summary.selected += 1;
    if (check.status === "passed") summary.passed += 1;
    else summary.failed += 1;
  }
  const allNotes = [...notes];
  for (const { lane, report } of lanes) {
    durationMs += Math.max(0, Number(report?.stats?.duration) || 0);
    const failedBefore = summary.failed;
    for (const fileSuite of report?.suites ?? []) {
      for (const { spec, titles } of specsOf(fileSuite, [])) {
        for (const test of spec.tests ?? []) {
          const status = statusOf(test);
          const last = decidingResultOf(test);
          const attempt = {};
          if (status === "failed" || status === "timed-out") {
            const message = plain(last?.error?.message ?? last?.errors?.[0]?.message ?? status);
            attempt.error = { message };
            const shot =
              screenshotOf(last) ??
              ownShot(spec.file ?? fileSuite.file ?? fileSuite.title, spec.title);
            if (shot !== null) {
              const to = `${copies.length}${extensionOf(shot)}`;
              copies.push({ from: shot, to });
              attempt.artifacts = [{ kind: "screenshot", path: to }];
            }
          }
          // The deciding attempt's own time (the card's Tests tab shows it per test); none for a skip.
          const took = Number(last?.duration);
          results.push({
            titlePath: [...titles, spec.title],
            file: spec.file ?? fileSuite.file ?? fileSuite.title,
            status,
            ...(status !== "skipped" && Number.isFinite(took) && took >= 0 ? { durationMs: Math.round(took) } : {}),
            attempts: [attempt],
          });
          if (status === "skipped") continue;
          summary.selected += 1;
          if (status === "passed") summary.passed += 1;
          else if (status === "flaky") summary.flaky += 1;
          else summary.failed += 1;
        }
      }
    }
    // Errors outside any test (global setup, a spec that does not load): a failure of the run.
    // Except a worker's teardown that ran out of time in a lane where no test failed (owner
    // 2026-12-09, a loaded Mac): every test it ran passed, so it is noted, not counted against the
    // card. It is not hidden either: Playwright (1.65) marks the run failed for it (worker errors),
    // so run.mjs exits non-zero and board-e2e.mjs ends with a harness error that names the note
    // (no round spent, the card is not blamed). With any failing test in the lane it still counts.
    const laneFailed = summary.failed > failedBefore;
    for (const error of report?.errors ?? []) {
      const message = plain(error?.message ?? error?.value ?? "error");
      if (!laneFailed && isTeardownTimeout(message)) {
        allNotes.push(`${lane} lane: ${teardownNote(message)}`);
        continue;
      }
      results.push({
        titlePath: [`${lane} lane error`],
        status: "failed",
        attempts: [{ error: { message } }],
      });
      summary.selected += 1;
      summary.failed += 1;
    }
  }
  for (const s of skipped) {
    results.push({
      titlePath: [`not run: ${s.reason}`],
      file: s.name,
      selected: false,
      status: "skipped",
      attempts: [],
    });
  }
  // Known-flaky tests a card run leaves out (scripts/board-e2e/quarantine.mjs): listed, not run.
  for (const q of quarantined) {
    results.push({
      titlePath: [q.title],
      file: q.spec,
      selected: false,
      status: "skipped",
      quarantined: true,
      attempts: [{ error: { message: `quarantined (not run): ${q.reason}, since ${q.since}` } }],
    });
  }
  return {
    doc: {
      schemaVersion: SCHEMA_VERSION,
      notes: allNotes,
      run: { durationMs: Math.round(durationMs), results, summary },
    },
    copies,
  };
}

/**
 * The board asks a card's pre-review run (board_run_e2e) to keep every screenshot its tests saved,
 * passing ones included, with `E2E_KEEP_SCREENSHOTS=all` (packages/server/src/kanban/test-run.ts).
 * The Test stage never sets it: its kept reports keep only the failures' last shot.
 */
export const KEEP_SCREENSHOTS_ENV = "E2E_KEEP_SCREENSHOTS";
export const KEEP_ALL_SCREENSHOTS = "all";
/** The most screenshots one report lists (the board keeps at most as many). */
export const SCREENSHOTS_LISTED_MAX = 100;

/**
 * Every screenshot the tests saved themselves, in record order (`e2e/test-results/<phase>-records.jsonl`
 * lines: `{ test, orderFile, screenshots: [path relative to e2e/] }`), each named
 * `<spec file> › <test> › <file name>`, at most `max`; `omitted`: how many more there were.
 * Pure: `from` stays relative to e2e/; the caller copies them.
 * @param {Iterable<any>} records
 */
export function allScreenshotsOf(records, max = SCREENSHOTS_LISTED_MAX) {
  const shots = [];
  let omitted = 0;
  for (const r of records) {
    if (typeof r?.test !== "string" || typeof r?.orderFile !== "string" || !Array.isArray(r.screenshots)) continue;
    for (const from of r.screenshots) {
      if (typeof from !== "string" || from === "") continue;
      if (shots.length >= max) {
        omitted += 1;
        continue;
      }
      shots.push({ name: `${r.orderFile} › ${r.test} › ${from.split("/").pop()}`, from });
    }
  }
  return { shots, omitted };
}

/** The `results/` name of the `index`th listed screenshot (its extension kept). */
export const listedScreenshotName = (index, from) => `all-${index}${extensionOf(from)}`;

/**
 * How each lane e2e/run.mjs started ended, from its `lanes.json` (`null`: not this run's): "functional
 * lane exit 1", "functional lane killed by SIGKILL". Lanes it skipped or did not start are left out.
 */
export function lanesEndedCopy(runLanes) {
  const parts = [];
  for (const [name, l] of Object.entries(runLanes?.lanes ?? {})) {
    if (l?.status !== "passed" && l?.status !== "failed") continue;
    parts.push(typeof l.signal === "string" && l.signal !== "" ? `${name} lane killed by ${l.signal}` : `${name} lane exit ${l.exitCode ?? "?"}`);
  }
  return parts.join(", ");
}

/**
 * Why there is no report when e2e/run.mjs wrote none: with its `lanes.json`, how the lanes it
 * started ended (AFT-624: a lane that dies before Playwright's end writes no JSON report).
 */
export const noLaneReportCopy = (runExit, runLanes = null) => {
  const ended = lanesEndedCopy(runLanes);
  return `e2e/run.mjs wrote no Playwright report (exit ${runExit ?? "signal"}${ended === "" ? "" : `; ${ended}`})`;
};

const RECORDED_FAILING = new Map([
  ["failed", "failed"],
  ["timedOut", "timed-out"],
]);

/**
 * AFT-624: the tests that failed by their own records (`e2e/test-results/<phase>-records.jsonl`, which
 * every test writes as it ends), as results, when the lane's Playwright report is missing (the lane
 * died before Playwright's end wrote it). A real failure is then reported as the card's, not hidden
 * behind a harness error; the message says the error text was lost with the report.
 */
export function recordedFailures(records, runExit, runLanes = null) {
  const seen = new Set();
  const out = [];
  for (const r of records) {
    const status = RECORDED_FAILING.get(r?.status);
    if (status === undefined || typeof r.test !== "string" || typeof r.orderFile !== "string") continue;
    const key = `${r.orderFile}\u0000${r.test}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      titlePath: [r.test],
      file: r.orderFile,
      status,
      ...(typeof r.durationMs === "number" ? { durationMs: r.durationMs } : {}),
      attempts: [
        {
          error: {
            message: `${status === "timed-out" ? "Timed out" : "Failed"} (from the test's own record; its error text was lost: ${noLaneReportCopy(runExit, runLanes)})`,
          },
        },
      ],
    });
  }
  return out;
}

/**
 * The checks to report given the lanes' reports (follow-ups B): with lane reports, the checks as
 * they are. Without any, null (the run is a harness error) unless a check failed or a test's own
 * record says it failed (AFT-624): those results must not be lost behind the missing report. A
 * failed check comes with the missing report as a failure of its own; recorded test failures carry
 * it in their messages.
 */
export function withoutLaneReports(lanes, checks, runExit, { records = [], runLanes = null } = {}) {
  if (lanes.length > 0) return checks;
  const recorded = recordedFailures(records, runExit, runLanes);
  if (recorded.length > 0) return [...checks, ...recorded];
  if (!checks.some((c) => FAILING.has(c.status))) return null;
  return [
    ...checks,
    { titlePath: ["e2e/run.mjs"], status: "failed", attempts: [{ error: { message: noLaneReportCopy(runExit, runLanes) } }] },
  ];
}

// ---------------------------------------------------------------- pre-existing on main
//
// Owner, 2026-12-07 (third restart): a whole-suite run inherits main's failures in specs main's
// own (affected-only) runs never selected. When such a run fails, the adapter re-runs only the
// failed tests at main's head, in a clean detached worktree; a test that fails there too is
// main's, not the card's. It stays in the report as failed, marked `preExistingOnMain`, and no
// longer counts against the card (summary.failed); the notes say so and name main's sha.

const FAILING = new Set(["failed", "timed-out"]);
/** What names one test across runs: its spec file's name and its title path. */
export const keyOf = (file, titlePath) => `${String(file ?? "").split("/").pop()}\u0000${titlePath.join(" › ")}`;

/** Whether a result is a failure of a test that can be re-run by name (not a lane error or a check). */
export const rerunnable = (r) =>
  r.selected !== false &&
  FAILING.has(r.status) &&
  r.check !== true &&
  // A quarantined test's nightly failure is reported apart (quarantine.mjs): never retried or blamed.
  r.quarantined !== true &&
  typeof r.file === "string" &&
  r.file !== "";

/**
 * What identifies a failure across two runs (follow-ups B): its message's first line and its
 * `Locator:` line (the assertion, and on what), digits (timings, ports, counts) as `#`. A test that
 * fails at main for another reason (a timeout under load where the card's run failed an assertion)
 * says nothing about whose code is at fault.
 */
export function failureSignature(message) {
  const lines = plain(message)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const locator = lines.find((l) => l.startsWith("Locator:"));
  return normalizeSignature([lines[0] ?? "", ...(locator === undefined || locator === lines[0] ? [] : [locator])].join(" | "));
}

/**
 * Follow-ups E: what differs between the card's run and main's for the same failure. Absolute
 * paths (the card's worktree against main's `$TMPDIR/ae2e-main-…` checkout) as `<path>`, uuids and
 * hex ids (card, thread, commit) as `<id>`, then digits as `#`.
 */
const normalizeSignature = (s) =>
  s
    .replace(/(?<![\w.:/])\/(?:[^\s'"`()<>,;/]+\/)+[^\s'"`()<>,;]*/g, "<path>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,}\b/gi, "<id>")
    .replace(/\d+/g, "#");

/**
 * The note the main check adds when no failure was marked pre-existing (`markPreExisting` adds its
 * own otherwise): it tells the failures that pass at main from those that fail there differently
 * (follow-ups E), never "none fails there" when some do. `passedOnMain` (`passedKeys` of main's
 * lanes): a failure that neither failed nor passed there did not run there (a spec main lacks, a
 * title the --grep missed) and is never said to pass there. null: every one ran there.
 */
export function mainCheckNote(doc, base, short, passedOnMain = null) {
  const counted = doc.run.results.filter((r) => rerunnable(r) && r.preExistingOnMain !== true);
  const differently = counted.filter((r) => r.mainChecked === true).length;
  const rest = counted.filter((r) => r.mainChecked !== true);
  const passes = passedOnMain === null ? rest.length : rest.filter((r) => passedOnMain.has(keyOf(r.file, r.titlePath))).length;
  const notRun = rest.length - passes;
  if (differently === 0 && notRun === 0) return `Checked against ${base} (${short}): none of the failures fails there.`;
  if (passes === 0 && notRun === 0) {
    return `Checked against ${base} (${short}): every failure fails there too, but differently, so each still counts against this change.`;
  }
  const parts = [
    ...(passes > 0 ? [`${passes} failure(s) pass there`] : []),
    ...(differently > 0 ? [`${differently} fail there too, but differently`] : []),
    ...(notRun > 0 ? [`${notRun} did not run there`] : []),
  ];
  return `Checked against ${base} (${short}): ${parts.join("; ")}. All count against this change.`;
}

/** What a failure that failed again run alone at main says (`markPreExisting`'s `failedAlone`). */
export const alsoFailsOnMainText = (mainSha) => `also fails on main (checked ${String(mainSha).slice(0, 10)}), so not this change's`;

const signatureOf = (r) => failureSignature(r.attempts?.at(-1)?.error?.message ?? r.status);

/** The failed tests of a report that can be re-run by name (lane errors and checks cannot). */
export function failedTests(doc) {
  return doc.run.results.filter(rerunnable).map((r) => ({
    file: String(r.file).split("/").pop(),
    titlePath: r.titlePath,
    key: keyOf(r.file, r.titlePath),
    signature: signatureOf(r),
  }));
}

/** The tests that failed in these Playwright lane reports: `failedTests`' `key` → its `signature`. */
export function failedKeys(lanes) {
  const { doc } = toReportDocument(lanes);
  return new Map(failedTests(doc).map((t) => [t.key, t.signature]));
}

/**
 * The tests that passed in these Playwright lane reports, by `keyOf` (a flaky pass, a skip or a
 * failure is not one). The main check's proof that a test passes at main: a test it did not run
 * there (a spec main lacks, a title the --grep missed, a torn lane report) is in neither list.
 */
export function passedKeys(lanes) {
  const { doc } = toReportDocument(lanes);
  return new Set(doc.run.results.filter((r) => r.status === "passed" && typeof r.file === "string").map((r) => keyOf(r.file, r.titlePath)));
}

/**
 * Marks the failures that also fail at main's head the same way (`onMain`: `failedKeys`, the same
 * `failureSignature`) as pre-existing: they stay listed as failed, with `preExistingOnMain`, and
 * leave `summary.failed` (counted in `summary.preExistingOnMain`). One that fails at main for
 * another reason still counts, and its message says how main failed (`mainChecked`: no other
 * main-check line is added). Returns a new document and the marked tests.
 */
/**
 * Harness 2026-12-13 (main's baseline, packages/server/src/kanban/main-baseline.ts): what the main
 * check saw at main's head, by the board's test names (`<file> › <title path>`): `passed`, the
 * re-run failures that ran there and passed (`passedOnMain`: `passedKeys` of main's lanes);
 * `failed`, those that fail there the same way. One that fails there differently, or that never
 * ran there (a spec main lacks, a title the --grep missed, a torn lane report), is in neither: the
 * baseline must not record a pass main never had. Read before `markPreExisting`.
 */
export function mainCheckResults(doc, onMain, mainSha, passedOnMain = new Set(), failedAlone = new Set()) {
  const passed = [];
  const failed = [];
  for (const r of doc.run.results) {
    if (!rerunnable(r)) continue;
    const name = [r.file, ...r.titlePath].filter((p) => p !== undefined && p !== "").join(" › ");
    const key = keyOf(r.file, r.titlePath);
    const atMain = onMain.get(key);
    if (atMain === undefined) {
      // Run alone at main after main's run left it without a result (main-check.mjs `checkAlone`).
      if (failedAlone.has(key)) failed.push(name);
      else if (passedOnMain.has(key)) passed.push(name);
    } else if (atMain === signatureOf(r)) failed.push(name);
  }
  return { sha: String(mainSha), passed, failed };
}

export function markPreExisting(doc, onMain, mainSha, failedAlone = new Set()) {
  const marked = [];
  const short = String(mainSha).slice(0, 10);
  let changed = false;
  const results = doc.run.results.map((r) => {
    if (!rerunnable(r)) return r;
    const key = keyOf(r.file, r.titlePath);
    const atMain = onMain.get(key);
    if (atMain === undefined && failedAlone.has(key)) {
      // Main's run left it without a result; run alone there, it failed too (main-check.mjs
      // `checkAlone`): main's, whatever its message there.
      changed = true;
      marked.push([String(r.file).split("/").pop(), ...r.titlePath].join(" › "));
      const attempts = r.attempts ?? [];
      const last = attempts.at(-1) ?? {};
      const message = `${last.error?.message ?? r.status}\n\n[${alsoFailsOnMainText(mainSha)}]`;
      return { ...r, preExistingOnMain: true, attempts: [...attempts.slice(0, -1), { ...last, error: { ...last.error, message } }] };
    }
    if (atMain === undefined) return r;
    changed = true;
    if (atMain !== signatureOf(r)) {
      const attempts = r.attempts ?? [];
      const last = attempts.at(-1) ?? {};
      const message = `${last.error?.message ?? r.status}\n\n[fails at main ${short} too, but differently (${atMain}), so this change's]`;
      return { ...r, mainChecked: true, attempts: [...attempts.slice(0, -1), { ...last, error: { ...last.error, message } }] };
    }
    marked.push([String(r.file).split("/").pop(), ...r.titlePath].join(" › "));
    return { ...r, preExistingOnMain: true };
  });
  if (!changed) return { doc, marked };
  if (marked.length === 0) return { doc: { ...doc, run: { ...doc.run, results } }, marked };
  return {
    doc: {
      ...doc,
      notes: [
        `Pre-existing on main (${short}): ${marked.length} failure(s) also fail at main's head and do not count against this change: ${marked.join("; ")}.`,
        ...(doc.notes ?? []),
      ],
      run: {
        ...doc.run,
        results,
        summary: { ...doc.run.summary, failed: doc.run.summary.failed - marked.length, preExistingOnMain: marked.length },
      },
    },
    marked,
  };
}

/**
 * Says on each failure that still counts what the main check found for it (`text`): the card's
 * failure list shows only names and messages, so "fails only with this change" or "not checked
 * against main: why" must sit in the message itself. `text`: the same for every failure, or a
 * function of the failure.
 */
export function annotateFailures(doc, text) {
  const results = doc.run.results.map((r) => {
    // A lane error or a check is never re-run (no test to name): the check says nothing about it.
    if (!rerunnable(r) || r.preExistingOnMain === true || r.mainChecked === true) return r;
    const attempts = r.attempts ?? [];
    const last = attempts.at(-1) ?? {};
    const message = `${last.error?.message ?? r.status}\n\n[${typeof text === "function" ? text(r) : text}]`;
    return { ...r, attempts: [...attempts.slice(0, -1), { ...last, error: { ...last.error, message } }] };
  });
  return { ...doc, run: { ...doc.run, results } };
}

const escapeHtml = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

/** A static HTML page of the report (no scripts, no links, nothing loaded): the board's "Open report". */
export function toHtml(doc, { selected = [] } = {}) {
  const { summary, results, durationMs } = doc.run;
  const failed = results.filter((r) => (r.status === "failed" || r.status === "timed-out") && r.quarantined !== true);
  const failing = failed.filter((r) => r.preExistingOnMain !== true);
  const preExisting = failed.filter((r) => r.preExistingOnMain === true);
  const flaky = results.filter((r) => r.status === "flaky" && r.quarantined !== true);
  // Known-flaky tests (quarantine.mjs): a card run lists them unrun; the nightly runs them apart.
  const quarantinedOut = results.filter((r) => r.quarantined === true && r.status === "skipped");
  const quarantinedRan = results.filter((r) => r.quarantined === true && r.status !== "skipped");
  const row = (r) =>
    `<li><b>${escapeHtml([r.file, ...r.titlePath].filter(Boolean).join(" › "))}</b>` +
    (r.attempts?.[0]?.error ? `<pre>${escapeHtml(r.attempts[0].error.message)}</pre>` : "") +
    "</li>";
  const list = (title, items) =>
    items.length === 0 ? "" : `<h2>${escapeHtml(title)}</h2><ul>${items.join("")}</ul>`;
  return [
    '<!doctype html><html><head><meta charset="utf-8"><title>Aftermath e2e</title>',
    "<style>body{font:14px system-ui;margin:2em;max-width:60em}pre{white-space:pre-wrap;background:#f4f4f4;padding:.5em}</style>",
    "</head><body><h1>Aftermath e2e (dev build)</h1>",
    `<p>${summary.passed} passed · ${summary.failed} failed${summary.preExistingOnMain ? ` · ${summary.preExistingOnMain} pre-existing on main` : ""} · ${summary.flaky ?? 0} flaky · ${(durationMs / 1000).toFixed(1)} s</p>`,
    list(
      "Notes",
      (doc.notes ?? []).map((n) => `<li>${escapeHtml(n)}</li>`),
    ),
    list(
      "Tests selected",
      selected.map((s) =>
        Array.isArray(s.tests)
          ? `<li>${escapeHtml(s.name)}<ul>${s.tests
              .map((t) => `<li>${escapeHtml(t.title)}: ${escapeHtml(t.why.join("; "))}</li>`)
              .join("")}</ul></li>`
          : `<li>${escapeHtml(s.name)} (whole spec): ${escapeHtml(s.why.join("; "))}</li>`,
      ),
    ),
    list("Failures", failing.map(row)),
    list("Pre-existing on main (also fail at main's head; not this change's)", preExisting.map(row)),
    list("Flaky (passed on retry)", flaky.map(row)),
    list("Quarantined (not run; known flaky, e2e/quarantine.json)", quarantinedOut.map(row)),
    list(
      "Quarantined (run apart; never counted)",
      quarantinedRan.map(
        (r) => `<li><b>${escapeHtml([r.file, ...r.titlePath].filter(Boolean).join(" › "))}</b>: ${escapeHtml(r.status)}</li>`,
      ),
    ),
    list("Passed", results.filter((r) => r.status === "passed" && r.quarantined !== true).map(row)),
    "</body></html>",
    "",
  ].join("\n");
}
