// The approving review's test instructions (owner 2026-12-09): a review judges the diff and hands
// what it wants run to the Test stage. The board tells the suite `E2E_TEST_INSTRUCTIONS`, JSON
// `{"specs":["e2e/a.spec.ts"],"repeatEach":5}` (packages/server/src/kanban/test-run.ts,
// `suiteInstructions`). This adds the specs to the selection (whole, within `--max` unless the whole
// suite runs) and runs the selection `repeatEach` times (`--repeat-each`), at most `REPEAT_MAX`.
// The board's time limit stays the owner's: the plan counts the repeats, and the board's budget
// never grows past the whole suite's. So the repeat is kept within it (`repeatWithinBudget`): a
// whole-suite run is never repeated, an affected run at most until it reaches the suite's size;
// the report's notes say when the repeat was cut and why.

import { testBlocksOf, unrunnableReason } from "./select.mjs";

export const INSTRUCTIONS_ENV = "E2E_TEST_INSTRUCTIONS";
/** The owner's time budget for one run (contracts' `TEST_REPEAT_MAX`). */
export const REPEAT_MAX = 5;
const ASKED = "the review asked the Test stage to run it";

/** The env's instructions, or null when unset or unreadable (then the run is as without them). */
export function readInstructions(env) {
  const raw = env[INSTRUCTIONS_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return null;
  const specs = Array.isArray(doc.specs) ? doc.specs.filter((s) => typeof s === "string" && s.trim() !== "") : [];
  const n = Number.isInteger(doc.repeatEach) ? doc.repeatEach : 1;
  const out = { specs: [...new Set(specs.map((s) => s.trim()))], repeatEach: Math.min(REPEAT_MAX, Math.max(1, n)) };
  // A "Flaky: <spec › test>" card's own tests (harness 2026-12-15): repeated alone, never the selection.
  const tests = Array.isArray(doc.repeatTests) ? doc.repeatTests.flatMap((t) => (typeof t === "string" ? [splitRepeatName(t)] : [])).filter((t) => t !== null) : [];
  if (tests.length === 0) return out;
  const each = Number.isInteger(doc.repeatTestsEach) ? doc.repeatTestsEach : FLAKY_REPEAT_DEFAULT;
  const unique = [...new Map(tests.map((t) => [`${t.spec}\u0000${t.title}`, t])).values()];
  return { ...out, repeatTests: unique, repeatTestsEach: Math.min(FLAKY_REPEAT_MAX, Math.max(1, each)) };
}

/**
 * Harness 2026-12-15: a "Flaky: <spec › test>" card proves its fix by running that test many times
 * on its own (`--repeat-each N --retries 0`), plus once the specs its change affects. The review's
 * repeat never multiplies the selection there: the cards that did ran the suite 5× over and always
 * ran out of time. The board's default N (contracts' `FLAKY_REPEAT_DEFAULT`) and the cap here.
 */
export const FLAKY_REPEAT_DEFAULT = 20;
export const FLAKY_REPEAT_MAX = 100;
const REPEAT_NAME_SEPARATOR = " › ";

/** `spec › … › title` (the quarantine's name) → `{ spec, title }`, or null. */
function splitRepeatName(name) {
  const parts = name.split(REPEAT_NAME_SEPARATOR);
  if (parts.length < 2) return null;
  const spec = (parts[0] ?? "").trim().split("/").pop() ?? "";
  const title = (parts.at(-1) ?? "").trim();
  return /\.spec\.ts$/.test(spec) && title !== "" ? { spec, title } : null;
}

/**
 * A flaky card's own tests, split from the selection: the selection without them (a spec run by
 * test drops them from its list; a spec run whole runs less them, `grepInvert`), and the tests to
 * repeat alone, those of e2e/ only (a test renamed or gone is said in the notes, not run).
 * `instructions` without `repeatTests`: null (the run is as before).
 * @param {(spec: string) => string[]} p.titlesOf the titles of a spec's tests
 */
export function splitRepeatTests(selection, instructions, { specs, titlesOf, captureBrowserInstalled }) {
  if (instructions === null || !Array.isArray(instructions.repeatTests) || instructions.repeatTests.length === 0) return null;
  const known = new Map(specs.map((s) => [s.name, s]));
  const notes = [];
  const tests = [];
  for (const t of instructions.repeatTests) {
    const spec = known.get(t.spec);
    if (spec === undefined || !titlesOf(t.spec).includes(t.title)) {
      notes.push(`The card's flaky test ${t.spec} › ${t.title} is not a test of e2e/ (renamed or removed?): not repeated.`);
      continue;
    }
    const reason = unrunnableReason(t.spec, spec.source, { captureBrowserInstalled });
    if (reason !== null) {
      notes.push(`The card's flaky test ${t.spec} › ${t.title} cannot run here (${reason}): not repeated.`);
      continue;
    }
    tests.push(t);
  }
  const each = instructions.repeatTestsEach;
  if (tests.length === 0) return { selection, tests, each, grepInvert: null, notes };
  const bySpec = new Map();
  for (const t of tests) bySpec.set(t.spec, [...(bySpec.get(t.spec) ?? []), t.title]);
  const run = [];
  let invert = false;
  for (const r of selection.run) {
    const out = bySpec.get(r.name);
    if (out === undefined) {
      run.push(r);
      continue;
    }
    if (r.tests !== null) {
      const keep = r.tests.filter((x) => !out.includes(x.title));
      if (keep.length > 0) run.push({ ...r, tests: keep, count: keep.length });
      continue;
    }
    const present = titlesOf(r.name).filter((title) => out.includes(title)).length;
    if (r.count - present > 0) {
      run.push({ ...r, count: r.count - present });
      invert = true;
    }
  }
  // The smoke set exists to run something: the repeated test is that something.
  const rest = selection.smoke ? [] : run;
  notes.push(
    `Ran ${tests.map((t) => `${t.spec} › ${t.title}`).join("; ")} up to ${each} times on its own (--repeat-each, no retry, stopped at the first failure): the card fixes this flaky test, so every run must pass on its first attempt.`,
  );
  if (instructions.repeatEach > 1)
    notes.push(`The review asked to run the tests ${instructions.repeatEach} times; on a flaky test's card only that test is repeated, the other selected tests run once.`);
  return {
    selection: { ...selection, run: rest, smoke: selection.smoke && rest.length > 0 },
    tests,
    each,
    grepInvert: invert ? repeatTestsGrep(tests) : null,
    notes,
  };
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The `--grep` that picks exactly these tests (Playwright matches "<project> <file> <describe…>
 * <title> <tags>"): each title pinned to its spec and ending there (or before a tag).
 */
export function repeatTestsGrep(tests) {
  return tests.map((t) => `(?:^| )${escapeRegExp(t.spec)} (?:.* )?${escapeRegExp(t.title)}(?= @|$)`).join("|");
}

/**
 * The Playwright args of the flaky test's own run: every repeat counts, none retried, and the run
 * stops at its first failed repeat (AFT-559: one failure already decides the card; the repeats left
 * only used the time, a 30-min test's 20 repeats ran until the budget cut them).
 */
export const repeatTestsArgs = (each) => ["--repeat-each", String(each), "--retries", "0", "--max-failures=1"];

/** The margin on one timed run's time when fitting the repeats left into the time left. */
export const REPEAT_FIT_MARGIN = 1.25;

/**
 * AFT-559: how many more times the flaky test runs after its first, timed run (`firstMs`), within
 * the time left before the stop time (`leftMs`): at most the `asked` repeats left, each counted at
 * `firstMs` × `REPEAT_FIT_MARGIN` (one after the other: a serial or heavy test gets no help from the
 * workers). No stop time (`leftMs` null, a run by hand): every repeat asked.
 */
export function repeatsWithinTime({ asked, firstMs, leftMs }) {
  const want = Math.max(0, Math.floor(asked));
  if (leftMs === null || leftMs === undefined || !Number.isFinite(leftMs)) return want;
  if (leftMs <= 0) return 0;
  const per = Math.max(1, firstMs) * REPEAT_FIT_MARGIN;
  return Math.min(want, Math.max(0, Math.floor(leftMs / per)));
}

const minutes = (ms) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`);

/** The report's note when the repeats were cut to the time left (null: every repeat asked ran). */
export function repeatsCutNote({ name, asked, ran, firstMs }) {
  if (ran >= asked) return null;
  return `Ran ${name} ${ran} of the ${asked} times asked: one run took ${minutes(firstMs)}, and more would pass the run's time limit.`;
}

/** A requested path as a spec name of `e2e/` (`e2e/a.spec.ts`, `./e2e/a.spec.ts`, `a.spec.ts`). */
const specNameOf = (path) => path.replace(/^\.\//, "").replace(/^e2e\//, "");

/**
 * The selection with the requested specs added (each runs whole), the notes saying what was added
 * or not and why, and the repeat count. `instructions` null: the selection as it was.
 */
export function applyInstructions(selection, instructions, { specs, captureBrowserInstalled, suiteTests = null, uncapped = false }) {
  if (instructions === null) return { selection, notes: [], repeatEach: 1 };
  // A flaky test's card: its test is repeated alone (`splitRepeatTests`); the selection runs once.
  if (Array.isArray(instructions.repeatTests) && instructions.repeatTests.length > 0) instructions = { ...instructions, repeatEach: 1 };
  const known = new Map(specs.map((s) => [s.name, s]));
  const run = selection.run.map((r) => ({ ...r, why: [...r.why] }));
  const notes = [];
  // `uncapped` (2026-12-13): a main batch's bisection probe runs every failing spec it was given.
  const cap = uncapped || selection.whole.length > 0 ? Number.POSITIVE_INFINITY : selection.max;
  for (const path of instructions.specs) {
    const name = specNameOf(path);
    const spec = known.get(name);
    if (spec === undefined) {
      notes.push(`The review asked for ${path}, which is not a spec in e2e/: not run.`);
      continue;
    }
    const reason = unrunnableReason(name, spec.source, { captureBrowserInstalled });
    if (reason !== null) {
      notes.push(`The review asked for ${name}, which the dev build cannot run here (${reason}).`);
      continue;
    }
    const whole = testBlocksOf(spec.source).blocks.length;
    const at = run.findIndex((r) => r.name === name);
    if (at !== -1) {
      run[at] = { ...run[at], tests: null, count: whole, why: [...run[at].why, ASKED] };
    } else if (run.length < cap) {
      run.push({ name, why: [ASKED], tests: null, count: whole });
    } else {
      notes.push(`The review asked for ${name}, but the run already has ${selection.max} specs (--max): not run.`);
      continue;
    }
    notes.push(`Ran ${name} whole: the review asked for it.`);
  }
  const repeatEach = repeatWithinBudget({ asked: instructions.repeatEach, whole: selection.whole.length > 0, tests: testCountOf(run), suiteTests });
  if (repeatEach > 1) notes.push(`Ran every selected test ${repeatEach} times: the review asked for it.`);
  if (repeatEach < instructions.repeatEach) {
    notes.push(
      selection.whole.length > 0
        ? `The review asked to run the tests ${instructions.repeatEach} times; not repeated: this run is the whole suite, and repeating it would pass the owner's time budget for one test run.`
        : `The review asked to run the tests ${instructions.repeatEach} times; ran them ${repeatEach} times: more would pass the owner's time budget for one test run (the whole suite's ${suiteTests} tests).`,
    );
  }
  return { selection: { ...selection, run }, notes, repeatEach };
}

const testCountOf = (run) => run.reduce((n, r) => n + r.count, 0);

/**
 * The repeat count the owner's time budget allows: the board's limit grows with the selection's
 * share of the suite, never past one whole-suite run (packages/server/src/kanban/test-slots.ts,
 * `suiteBudgetMs`). So a whole-suite run is never repeated, and an affected run is repeated at most
 * as often as its tests × repeats stay within the suite's size. `suiteTests` unknown (null): as asked.
 */
export function repeatWithinBudget({ asked, whole, tests, suiteTests }) {
  if (asked <= 1) return 1;
  if (whole) return 1;
  if (suiteTests === null || suiteTests === undefined || tests <= 0) return asked;
  return Math.max(1, Math.min(asked, Math.floor(suiteTests / tests)));
}

/** The Playwright args of a repeat count. */
export const repeatArgs = (repeatEach) => (repeatEach > 1 ? ["--repeat-each", String(repeatEach)] : []);
