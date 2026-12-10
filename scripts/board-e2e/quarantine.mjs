// Known-flaky e2e tests, set aside (owner 2026-12-09, "first rescue the system"):
// - `e2e/quarantine.json` lists them (spec › title, reason, since, link), filled from the board's
//   flaky ledger. It is a test file: a test turn's change to it is guarded like any other (C0-4,
//   packages/server/src/kanban/test-paths.ts: everything under the repo-root `e2e/`).
// - A card's test run skips them (`applyQuarantine`: dropped from the selected tests, and a
//   `--grep-invert` for a spec that runs whole) and lists them as "quarantined (not run)".
// - The nightly run (`board-e2e.mjs --nightly`) runs them; their results are reported apart and do
//   not fail the run (`markQuarantined`). After `releaseAfter` (5) clean nightly runs in a row a
//   test leaves the list (`nightlyRelease`); a failure or a flaky pass starts the count again, a
//   night that did not run it leaves the count as it was.
// Pure: the caller reads and writes the files.

export const QUARANTINE_FILE = "e2e/quarantine.json";
/** Clean nightly runs in a row after which a test leaves quarantine. */
export const RELEASE_AFTER = 5;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** What names one quarantined test: its spec file and its title. */
export const quarantineKey = (spec, title) => `${spec} › ${title}`;
const specOf = (file) => String(file ?? "").split("/").pop();

/**
 * The list in `e2e/quarantine.json`. Throws on a malformed file: a broken list must stop the run,
 * not quietly run (or skip) the wrong tests.
 * @returns {{ doc: object, tests: Array<{spec: string, title: string, reason: string, since: string, link: string|null}>, releaseAfter: number }}
 */
export function parseQuarantine(text) {
  const doc = JSON.parse(text);
  if (doc === null || typeof doc !== "object" || !Array.isArray(doc.tests))
    throw new Error(`${QUARANTINE_FILE}: expected an object with a "tests" array`);
  const seen = new Set();
  for (const [i, t] of doc.tests.entries()) {
    for (const field of ["spec", "title", "reason", "since"])
      if (typeof t?.[field] !== "string" || t[field].trim() === "")
        throw new Error(`${QUARANTINE_FILE}: tests[${i}] needs a non-empty "${field}"`);
    if (!/\.spec\.ts$/.test(t.spec) || t.spec.includes("/"))
      throw new Error(`${QUARANTINE_FILE}: tests[${i}].spec must be a file name of e2e/ (x.spec.ts)`);
    const key = quarantineKey(t.spec, t.title);
    if (seen.has(key)) throw new Error(`${QUARANTINE_FILE}: ${key} is listed twice`);
    seen.add(key);
  }
  const releaseAfter = Number.isInteger(doc.releaseAfter) && doc.releaseAfter > 0 ? doc.releaseAfter : RELEASE_AFTER;
  return { doc, tests: doc.tests, releaseAfter };
}

/**
 * `e2e/quarantine.json`'s text for a list: the document's other fields as they were, one test per
 * line (the checked-in file is in this form, so a release changes only the released lines).
 */
export function formatQuarantine(doc, tests = doc.tests) {
  const pair = ([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`;
  const head = Object.entries(doc)
    .filter(([k]) => k !== "tests")
    .map((e) => `  ${pair(e)},`);
  const rows = tests.map((t, i) => `    { ${Object.entries(t).map(pair).join(", ")} }${i < tests.length - 1 ? "," : ""}`);
  return ["{", ...head, `  "tests": [${rows.length === 0 ? "]" : ""}`, ...(rows.length === 0 ? [] : [...rows, "  ]"]), "}", ""].join("\n");
}

/**
 * The `--grep-invert` part that leaves these tests out, or null for none. Playwright matches it
 * against "<project> <file> <describe titles…> <title> <tags>": the title is pinned to its spec and
 * must end there (or before a tag), so `pipeline-switch-off` never hides `pipeline-switch-off-mid-review`.
 */
export function quarantineGrepInvert(tests) {
  if (tests.length === 0) return null;
  return tests
    .map((t) => `(?:^| )${escapeRegExp(t.spec)} (?:.* )?${escapeRegExp(t.title)}(?= @|$)`)
    .join("|");
}

/**
 * The selection with the quarantined tests left out: a spec run by test drops them from its list;
 * a spec run whole keeps running, less them (`grepInvert`). A spec left with no test is dropped;
 * a selection left with nothing runs `smoke` instead. Only the quarantined tests of selected specs
 * are listed (`quarantined`): the others would not have run anyway.
 * @param {object} selection `selectSpecs`' (or `applyInstructions`') selection
 * @param {Array<object>} tests `parseQuarantine(...).tests`
 * @param {object} p
 * @param {(spec: string) => string[]} p.titlesOf the titles of a spec's tests
 * @param {{name: string, count: number}|null} [p.smoke] what runs when nothing is left
 */
export function applyQuarantine(selection, tests, { titlesOf, smoke = null }) {
  if (tests.length === 0) return { selection: { ...selection, quarantined: [] }, quarantined: [], grepInvert: null };
  const bySpec = new Map();
  for (const t of tests) bySpec.set(t.spec, [...(bySpec.get(t.spec) ?? []), t]);
  const quarantined = [];
  const run = [];
  for (const r of selection.run) {
    const listed = bySpec.get(r.name) ?? [];
    if (listed.length === 0) {
      run.push(r);
      continue;
    }
    if (r.tests !== null) {
      const out = new Set(listed.map((t) => t.title));
      const keep = r.tests.filter((t) => !out.has(t.title));
      quarantined.push(...listed.filter((q) => r.tests.some((t) => t.title === q.title)));
      if (keep.length > 0) run.push({ ...r, tests: keep, count: keep.length });
      continue;
    }
    const titles = new Set(titlesOf(r.name));
    const present = listed.filter((q) => titles.has(q.title));
    quarantined.push(...present);
    const count = r.count - present.length;
    if (count > 0) run.push(present.length === 0 ? r : { ...r, count });
  }
  if (run.length === 0 && selection.run.length > 0 && smoke !== null)
    run.push({ name: smoke.name, why: ["smoke set (every selected test is quarantined)"], tests: null, count: smoke.count });
  return {
    selection: { ...selection, run, quarantined },
    quarantined,
    grepInvert: quarantineGrepInvert(quarantined),
  };
}

/** The report note of a card run's quarantined tests. */
export function quarantineNote(quarantined) {
  if (quarantined.length === 0) return null;
  return `Quarantined (not run): ${quarantined.length} known-flaky test(s) of ${QUARANTINE_FILE}; the nightly run runs them: ${quarantined
    .map((q) => `${quarantineKey(q.spec, q.title)} (${q.reason}, since ${q.since})`)
    .join("; ")}.`;
}

const FAILING = new Set(["failed", "timed-out"]);

/**
 * The result of a quarantined test in a `report-1` document (as `markQuarantined` left it, or not
 * yet marked), or undefined when it did not run.
 */
const resultOf = (results, t) =>
  results.find(
    (r) =>
      (r.selected !== false || r.quarantined === true) &&
      r.status !== "skipped" &&
      specOf(r.file) === t.spec &&
      r.titlePath?.at(-1) === t.title,
  );

/**
 * The nightly run's report with the quarantined tests reported apart: each is marked `quarantined`
 * and `selected: false` (the board then neither lists it as a failure nor counts it), and leaves the
 * summary's counts (`summary.quarantined` has its own). So a failure of one neither fails the night
 * nor goes to the retry or the main check (`rerunnable` skips it). A note lists them; so does the
 * HTML report ("Quarantined (run apart)").
 */
export function markQuarantined(doc, tests) {
  const keys = new Set(tests.map((t) => quarantineKey(t.spec, t.title)));
  const passed = [];
  const failing = [];
  let flaky = 0;
  const results = doc.run.results.map((r) => {
    if (r.selected === false || r.status === "skipped" || !keys.has(quarantineKey(specOf(r.file), r.titlePath?.at(-1))))
      return r;
    const name = quarantineKey(specOf(r.file), r.titlePath.at(-1));
    if (FAILING.has(r.status)) failing.push(name);
    else {
      if (r.status === "flaky") flaky += 1;
      passed.push(name);
    }
    return { ...r, selected: false, quarantined: true };
  });
  const ran = passed.length + failing.length;
  if (tests.length === 0) return doc;
  const notRun = tests.length - ran;
  const note = `Quarantined tests (run apart, never counted against the run): ${passed.length} passed, ${failing.length} failed${notRun > 0 ? `, ${notRun} not run` : ""}${failing.length > 0 ? `. Failed: ${failing.join("; ")}` : ""}.`;
  const s = doc.run.summary;
  return {
    ...doc,
    notes: [...(doc.notes ?? []), note],
    run: {
      ...doc.run,
      results,
      summary: {
        ...s,
        selected: s.selected - ran,
        passed: s.passed - (passed.length - flaky),
        failed: s.failed - failing.length,
        flaky: (s.flaky ?? 0) - flaky,
        quarantined: { passed: passed.length, failed: failing.length, notRun },
      },
    },
  };
}

/**
 * After a nightly run: each quarantined test's clean-run count (`state`, kept outside the tree),
 * and the tests that leave quarantine. A pass (first attempt) counts one more; a failure or a
 * flaky pass sets it back to 0; a test the night did not run keeps its count. At `releaseAfter`
 * it is released: dropped from the list. Its count stays in `state` until the list itself no
 * longer has it (review of 2026-12-10): the board's nightly runs in a scratch worktree that is
 * removed after it, so the shrunk list it writes is lost until someone removes the test from the
 * committed list; meanwhile every clean night releases it again (and says so) instead of counting
 * from 0. A test no longer in the list leaves `state`.
 * @param {Array<object>} tests the list
 * @param {Record<string, {clean: number, last?: string, lastStatus?: string}>} state
 * @param {Array<object>} results the night's `report-1` results
 * @returns {{ tests: Array<object>, state: object, released: Array<object>, notes: string[] }}
 */
export function nightlyRelease(tests, state, results, { releaseAfter = RELEASE_AFTER, now = new Date().toISOString() } = {}) {
  const next = {};
  const keep = [];
  const released = [];
  const notes = [];
  for (const t of tests) {
    const key = quarantineKey(t.spec, t.title);
    const before = state[key] ?? { clean: 0 };
    const r = resultOf(results, t);
    let entry = before;
    if (r !== undefined) {
      const clean = r.status === "passed" && r.flakyOnRetry !== true;
      entry = { clean: clean ? (before.clean ?? 0) + 1 : 0, last: now, lastStatus: r.status };
    }
    next[key] = entry;
    if (entry.clean >= releaseAfter) {
      released.push(t);
      continue;
    }
    keep.push(t);
  }
  if (released.length > 0)
    notes.push(
      `Released from quarantine after ${releaseAfter} clean nightly runs: ${released.map((t) => quarantineKey(t.spec, t.title)).join("; ")}. Remove ${released.length === 1 ? "it" : "them"} from ${QUARANTINE_FILE} on main and commit: this checkout's updated copy may not be kept (the board's nightly worktree is removed after the run); until then each clean night releases ${released.length === 1 ? "it" : "them"} again.`,
    );
  return { tests: keep, state: next, released, notes };
}
