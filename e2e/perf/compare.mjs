// node e2e/perf/compare.mjs [--baseline e2e/perf/baseline.json]
// Prints `metric | baseline | now | Δ% | budget | ok` for every metric of the current
// e2e/artifacts/phase-4b/*.json and every budget, then one row per metric of every other phase's
// `perf.json` (phases 5, 5b, 6 and 8 each write a different shape; `normalisePerf` reads them all).
// Writes e2e/artifacts/phase-8/perf-comparison.json for `verify-index.mjs`, which does the judging.
// Informs only: always exits 0.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = resolve(here, "../artifacts/phase-4b");
const BUDGETS = join(here, "budgets.json");
const DEFAULT_BASELINE = join(here, "baseline.json");
const ARTIFACTS_ROOT = resolve(here, "../artifacts");
const OUTPUT_DIR = join(ARTIFACTS_ROOT, "phase-8");
const OUTPUT = join(OUTPUT_DIR, "perf-comparison.json");
const PHASES_FILE = resolve(here, "../helpers/phases.json");
const PHASE_4B = "phase-4b";
const PERF_FILE = "perf.json";
const UNKNOWN_SHAPE = "UNKNOWN-SHAPE";
const NULL_ROW = "NULL";
const SKIP_FILES = new Set(["report.json", "comparison.json"]);
const NONE = "—";
const PERCENT = 100;
const DECIMALS = 2;

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};

/**
 * Numeric (and `null`) top-level metrics of `{ test, metrics }` files, keyed `<test>.<metric>`.
 * `null` means the instrument measured nothing; it is kept so a dead instrument never reads as a pass.
 */
const flattenTests = (tests) => {
  const out = {};
  for (const t of tests) {
    if (t === null || typeof t !== "object" || typeof t.test !== "string") continue;
    for (const [k, v] of Object.entries(t.metrics ?? {})) if (typeof v === "number" || v === null) out[`${t.test}.${k}`] = v;
  }
  return out;
};

/**
 * A baseline is either flat (`{ metrics: { "<test>.<metric>": n } }`), or per test
 * (`{ "<test>": { test, metrics } }` / an array of artifact objects).
 */
const flattenBaseline = (json) => {
  if (json === null) return {};
  if (json.metrics !== undefined && typeof json.metrics === "object" && !Array.isArray(json.metrics)) {
    // A value is a number, or `{ median, runs, spread, unit }` (the committed baseline.json shape).
    const flat = Object.entries(json.metrics)
      .map(([k, v]) => [k, v !== null && typeof v === "object" ? v.median : v])
      .filter(([k, v]) => k.includes(".") && typeof v === "number");
    if (flat.length > 0) return Object.fromEntries(flat);
  }
  return flattenTests(Array.isArray(json) ? json : Object.values(json));
};

const args = process.argv.slice(2);
const at = args.indexOf("--baseline");
const baselinePath = at >= 0 && args[at + 1] ? resolve(args[at + 1]) : DEFAULT_BASELINE;
const baseline = existsSync(baselinePath) ? flattenBaseline(readJson(baselinePath)) : {};
const budgets = readJson(BUDGETS) ?? {};
// Task 5 review M5: a row is a ceiling (`max`) or a floor (`min`), never both.
for (const [key, b] of Object.entries(budgets)) {
  if (b !== null && typeof b === "object" && typeof b.max === "number" && typeof b.min === "number") {
    throw new Error(`budgets.json: ${key} names both max and min`);
  }
}
const files = existsSync(ARTIFACTS)
  ? readdirSync(ARTIFACTS).filter((f) => f.endsWith(".json") && !SKIP_FILES.has(f))
  : [];
const now = flattenTests(files.map((f) => readJson(join(ARTIFACTS, f))));

const limitOf = (key, b) => {
  if (b.relativeTo === undefined) return typeof b.max === "number" ? b.max : typeof b.min === "number" ? b.min : null;
  const ref = b.relativeTo === "baseline" ? baseline[key] : (now[b.relativeTo] ?? baseline[b.relativeTo]);
  if (typeof ref !== "number") return null;
  const limit = ref * (b.factor ?? 1);
  return typeof b.floor === "number" ? Math.max(limit, b.floor) : limit;
};

/** Phase 5's own budgets (enforced by `recordPerf`, reported in `artifacts/phase-5/perf.json`). */
/** A later phase's own budget section (`"phase-5"`, `"phase-5b"`, `"phase-6"`, ...): not a phase-4b metric. */
const PHASE_SECTION = /^phase-/;
const NULL_SHOWN = "null";
/** A hard budget whose metric came back `null`: a dead instrument, reported as a failure. */
const NULL_ON_HARD = "NULL";
const fmt = (n) => (typeof n === "number" ? String(Number(n.toFixed(DECIMALS))) : n === null ? NULL_SHOWN : NONE);
const keys = [...new Set([...Object.keys(now), ...Object.keys(budgets).filter((k) => !k.startsWith("$") && !k.startsWith("_") && !PHASE_SECTION.test(k))])].sort();
const rows = [["metric", "baseline", "now", "Δ%", "budget", "ok"]];
for (const key of keys) {
  const b = budgets[key];
  const base = baseline[key];
  const cur = now[key];
  const delta = typeof base === "number" && typeof cur === "number" && base !== 0 ? ((cur - base) / base) * PERCENT : null;
  let budget = NONE;
  let ok = NONE;
  if (b !== undefined && typeof b === "object") {
    const limit = limitOf(key, b);
    const unit = b.unit ? ` ${b.unit}` : "";
    const floor = typeof b.min === "number";
    budget = limit === null ? `? (${b.relativeTo} × ${b.factor})` : `${floor ? "≥" : "≤"} ${fmt(limit)}${unit}${b.hard ? " H" : ""}`;
    if (cur === null) ok = b.hard ? NULL_ON_HARD : NULL_SHOWN;
    else if (typeof cur === "number" && limit !== null) {
      let pass = floor ? cur >= limit : cur <= limit;
      if (!pass && b.alt && typeof now[b.alt.metric] === "number") pass = now[b.alt.metric] <= b.alt.max;
      ok = pass ? "ok" : b.informational ? "info" : "MISS";
    }
  }
  rows.push([key, fmt(base), fmt(cur), delta === null ? NONE : `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}`, budget, ok]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i])).join(" | "));
if (Object.keys(baseline).length === 0) console.log(`(no baseline at ${baselinePath})`);

// ---- the normalised comparison ------------------------------------------------------------

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isMeasure = (v) => v === null || (typeof v === "number" && Number.isFinite(v));
const unknownRow = (phase, test, detail) => ({ phase, test, metric: detail, value: null, budget: null, H: false, informational: false, ok: UNKNOWN_SHAPE });

/** `{ phase, test, metric, value, budget, H, informational, ok }` for one measured metric. */
/**
 * Only an explicit `informational: true` makes a row informational (M4): a row with no numeric
 * budget that is not marked so (a typo'd budget key, a missing cross-phase input) is "NULL", never a
 * silent pass, and so is a missing value of a judged row.
 */
const makeRow = (phase, test, metric, value, budget, flags) => {
  const hasBudget = typeof budget === "number";
  const informational = flags.informational === true;
  let ok;
  if (informational) ok = true;
  else if (value === null || !hasBudget) ok = NULL_ROW;
  else if (typeof flags.ok === "boolean") ok = flags.ok;
  else ok = value <= budget;
  return { phase, test, metric, value, budget: hasBudget ? budget : null, H: flags.H === true, informational, ok };
};

/**
 * One phase's `perf.json`, in whichever of the three shapes it was written:
 * - phases 5 and 8: `{ "<test>": { metrics: { "<metric>": { value, budget, ok, hard, informational?, unit? } }, measured } }`
 *   (phase 8 through the shared `mergePerf` in e2e/helpers/report.ts);
 * - phases 5b and 6: `[ { test, metric, value, budget, ok?, hard? | H?, informational? } ]`.
 * Anything else, or a row that is not a measurement, is a row of its own with `ok: "UNKNOWN-SHAPE"`.
 */
export function normalisePerf(phase, json) {
  const out = [];
  if (Array.isArray(json)) {
    for (const [i, r] of json.entries()) {
      if (!isObject(r) || typeof r.test !== "string" || typeof r.metric !== "string" || !isMeasure(r.value)) {
        out.push(unknownRow(phase, PERF_FILE, `row ${i}`));
        continue;
      }
      out.push(makeRow(phase, r.test, r.metric, r.value, r.budget, { H: r.H === true || r.hard === true, informational: r.informational === true, ok: r.ok }));
    }
    return out;
  }
  if (isObject(json) && Object.values(json).length > 0 && Object.values(json).every((t) => isObject(t) && isObject(t.metrics))) {
    for (const [test, t] of Object.entries(json)) {
      for (const [metric, m] of Object.entries(t.metrics)) {
        if (!isObject(m) || !isMeasure(m.value)) {
          out.push(unknownRow(phase, test, metric));
          continue;
        }
        out.push(makeRow(phase, test, metric, m.value, m.budget, { H: m.hard === true || m.H === true, informational: m.informational === true, ok: m.ok }));
      }
    }
    return out;
  }
  return [unknownRow(phase, PERF_FILE, "unrecognised perf.json shape")];
}

const rowsFor4b = keys.map((key) => {
  const b = budgets[key];
  const cur = now[key];
  const at = key.indexOf(".");
  const test = at < 0 ? key : key.slice(0, at);
  const metric = at < 0 ? key : key.slice(at + 1);
  const limit = b !== undefined && typeof b === "object" ? limitOf(key, b) : null;
  const status = rows.find((r) => r[0] === key)?.[5] ?? NONE;
  const flags = { H: b?.hard === true, informational: b?.informational === true || b === undefined || limit === null };
  if (status === "MISS") return { phase: PHASE_4B, test, metric, value: cur ?? null, budget: limit, ...flags, ok: false };
  if (status === NULL_ON_HARD) return { phase: PHASE_4B, test, metric, value: null, budget: limit, ...flags, ok: NULL_ROW };
  // A soft budget on a metric a hidden window may leave null, "info" and the unbudgeted: nothing to judge.
  return { phase: PHASE_4B, test, metric, value: typeof cur === "number" ? cur : null, budget: limit, ...flags, informational: flags.informational || status === "info" || status === NULL_SHOWN, ok: true };
});

const phaseList = existsSync(PHASES_FILE) ? (readJson(PHASES_FILE)?.phases ?? []) : [];
const otherRows = [];
for (const phase of phaseList) {
  if (phase === PHASE_4B) continue;
  const file = join(ARTIFACTS_ROOT, phase, PERF_FILE);
  if (!existsSync(file)) continue;
  const json = readJson(file);
  otherRows.push(...(json === null ? [unknownRow(phase, PERF_FILE, "unreadable perf.json")] : normalisePerf(phase, json)));
}
const comparison = [...rowsFor4b, ...otherRows];

if (otherRows.length > 0) {
  const verdict = (r) => (r.ok === true ? (r.informational ? "info" : "ok") : r.ok === false ? (r.informational ? "info" : "MISS") : r.ok);
  const table = [["phase", "test.metric", "value", "budget", "ok"]];
  for (const r of otherRows) table.push([r.phase, `${r.test}.${r.metric}`, fmt(r.value), r.budget === null ? NONE : `≤ ${fmt(r.budget)}${r.H ? " H" : ""}`, verdict(r)]);
  const w = table[0].map((_, i) => Math.max(...table.map((r) => r[i].length)));
  console.log("");
  for (const r of table) console.log(r.map((c, i) => c.padEnd(w[i])).join(" | "));
}

mkdirSync(OUTPUT_DIR, { recursive: true });
writeFileSync(OUTPUT, JSON.stringify({ rows: comparison }, null, 2) + "\n");
console.log(`\nperf comparison: ${comparison.length} rows -> ${OUTPUT}`);
process.exit(0);
