// The approving review's test instructions (owner 2026-12-09): a review judges the diff and hands
// what it wants run to the Test stage. The board tells the suite `E2E_TEST_INSTRUCTIONS`, JSON
// `{"specs":["e2e/a.spec.ts"],"repeatEach":5}` (packages/server/src/kanban/test-run.ts,
// `suiteInstructions`). This adds the specs to the selection (whole, within `--max` unless the whole
// suite runs) and runs the selection `repeatEach` times (`--repeat-each`), at most `REPEAT_MAX`.
// The board's time limit stays the owner's: the plan counts the repeats, and the board's budget
// never grows past the whole suite's.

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
  return { specs: [...new Set(specs.map((s) => s.trim()))], repeatEach: Math.min(REPEAT_MAX, Math.max(1, n)) };
}

/** A requested path as a spec name of `e2e/` (`e2e/a.spec.ts`, `./e2e/a.spec.ts`, `a.spec.ts`). */
const specNameOf = (path) => path.replace(/^\.\//, "").replace(/^e2e\//, "");

/**
 * The selection with the requested specs added (each runs whole), the notes saying what was added
 * or not and why, and the repeat count. `instructions` null: the selection as it was.
 */
export function applyInstructions(selection, instructions, { specs, captureBrowserInstalled }) {
  if (instructions === null) return { selection, notes: [], repeatEach: 1 };
  const known = new Map(specs.map((s) => [s.name, s]));
  const run = selection.run.map((r) => ({ ...r, why: [...r.why] }));
  const notes = [];
  const cap = selection.whole.length > 0 ? Number.POSITIVE_INFINITY : selection.max;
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
  if (instructions.repeatEach > 1) notes.push(`Ran every selected test ${instructions.repeatEach} times: the review asked for it.`);
  return { selection: { ...selection, run }, notes, repeatEach: instructions.repeatEach };
}

/** The Playwright args of a repeat count. */
export const repeatArgs = (repeatEach) => (repeatEach > 1 ? ["--repeat-each", String(repeatEach)] : []);
