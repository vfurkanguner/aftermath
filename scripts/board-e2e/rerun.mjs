// Re-run only the failed tests (harness 2026-12-13, packages/server/src/kanban/main-baseline.ts).
//
// A card's suite that failed while main had moved is tested again after the board merges main into
// its branch. That run used to take the whole selection again; now the board tells it
// `E2E_RERUN={"tests":[…],"sinceSha":"…"}`: the failed tests (report names, `<spec> › … › <title>`)
// and the branch's merge base with main when they failed. The run then selects only those tests,
// plus the specs main's new commits (`sinceSha`..the new merge base) affect, by the same rules as a
// card's change (select.mjs). The whole suite still runs when main's commits call for it.

export const RERUN_ENV = "E2E_RERUN";
const SHA = /^[0-9a-f]{7,64}$/i;
const NAME_SEPARATOR = " › ";
export const RERUN_WHY = "failed before main moved";

/** The board's re-run instruction, or null (none, or unreadable: the run selects as usual). */
export function readRerun(env) {
  const raw = env[RERUN_ENV];
  if (raw === undefined || raw.trim() === "") return null;
  try {
    const doc = JSON.parse(raw);
    if (!Array.isArray(doc?.tests) || doc.tests.length === 0) return null;
    const tests = doc.tests.filter((t) => typeof t === "string" && t.includes(NAME_SEPARATOR));
    if (tests.length === 0) return null;
    const sinceSha = typeof doc.sinceSha === "string" && SHA.test(doc.sinceSha) ? doc.sinceSha : null;
    return { tests, sinceSha };
  } catch {
    return null;
  }
}

/** `<spec> › … › <title>` → { spec, title } (null: not a spec's test). */
export function splitTestName(name) {
  const parts = name.split(NAME_SEPARATOR);
  if (parts.length < 2) return null;
  const spec = parts[0].trim();
  const title = parts.at(-1).trim();
  return spec.endsWith(".spec.ts") && title !== "" ? { spec, title } : null;
}

/**
 * The selection for a re-run: `fromMain` (what main's new commits select; its smoke set dropped)
 * with the failed tests added to their specs. A spec main's commits run whole stays whole; a
 * failed test of a spec that no longer exists is left out. `countOf(spec, tests)`: the spec's test
 * count for that list (null: whole). `specOf(spec)`: the selection's name for a report's spec
 * name (`specNameOf`; default: the same name).
 */
export function rerunSelection(fromMain, tests, { known, countOf, specOf = (spec) => spec }) {
  const run = fromMain.smoke ? [] : fromMain.run.map((r) => ({ ...r, why: [...r.why], tests: r.tests === null ? null : [...r.tests] }));
  for (const name of tests) {
    const t = splitTestName(name);
    const spec = t === null ? null : specOf(t.spec);
    if (spec === null || !known.has(spec)) continue;
    let entry = run.find((r) => r.name === spec);
    if (entry === undefined) {
      entry = { name: spec, why: [RERUN_WHY], tests: [], count: 0 };
      run.push(entry);
    } else if (!entry.why.includes(RERUN_WHY)) entry.why.push(RERUN_WHY);
    if (entry.tests !== null && !entry.tests.some((x) => x.title === t.title)) entry.tests.push({ title: t.title, why: [RERUN_WHY] });
  }
  for (const r of run) r.count = countOf(r.name, r.tests);
  if (run.length === 0) return fromMain;
  return { ...fromMain, run, smoke: false };
}

/**
 * Review of AFT-544: a report names a test's spec by its file name (`iphone-sim.spec.ts`), the
 * selection by its path under e2e (`ios/iphone-sim.spec.ts`). The selection's name for a report's
 * spec name, given every spec's selection name (a name already in that form maps to itself).
 */
export function specNameOf(names) {
  const byFile = new Map();
  for (const n of names) byFile.set(n.split("/").pop(), n);
  for (const n of names) byFile.set(n, n);
  return (spec) => byFile.get(spec) ?? spec;
}

/** The report's note for a re-run (exact copy). */
export const rerunNote = (count, sinceSha) =>
  `Re-ran only the ${count} test(s) that failed before main moved${sinceSha === null ? "" : `, and the specs main's commits since ${sinceSha.slice(0, 10)} affect`}.`;
