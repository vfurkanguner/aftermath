// node e2e/perf/compare.mjs [--baseline e2e/perf/baseline.json]
// Prints `metric | baseline | now | Δ% | budget | ok` for every metric of the current
// e2e/artifacts/phase-4b/*.json and every budget. Informs only: always exits 0.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = resolve(here, "../artifacts/phase-4b");
const BUDGETS = join(here, "budgets.json");
const DEFAULT_BASELINE = join(here, "baseline.json");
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
const files = existsSync(ARTIFACTS)
  ? readdirSync(ARTIFACTS).filter((f) => f.endsWith(".json") && !SKIP_FILES.has(f))
  : [];
const now = flattenTests(files.map((f) => readJson(join(ARTIFACTS, f))));

const limitOf = (key, b) => {
  if (b.relativeTo === undefined) return typeof b.max === "number" ? b.max : null;
  const ref = b.relativeTo === "baseline" ? baseline[key] : (now[b.relativeTo] ?? baseline[b.relativeTo]);
  if (typeof ref !== "number") return null;
  const limit = ref * (b.factor ?? 1);
  return typeof b.floor === "number" ? Math.max(limit, b.floor) : limit;
};

/** Phase 5's own budgets (enforced by `recordPerf`, reported in `artifacts/phase-5/perf.json`). */
const PHASE_5_SECTION = "phase-5";
const NULL_SHOWN = "null";
/** A hard budget whose metric came back `null`: a dead instrument, reported as a failure. */
const NULL_ON_HARD = "NULL";
const fmt = (n) => (typeof n === "number" ? String(Number(n.toFixed(DECIMALS))) : n === null ? NULL_SHOWN : NONE);
const keys = [...new Set([...Object.keys(now), ...Object.keys(budgets).filter((k) => !k.startsWith("$") && !k.startsWith("_") && k !== PHASE_5_SECTION)])].sort();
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
    budget = limit === null ? `? (${b.relativeTo} × ${b.factor})` : `≤ ${fmt(limit)}${unit}${b.hard ? " H" : ""}`;
    if (cur === null) ok = b.hard ? NULL_ON_HARD : NULL_SHOWN;
    else if (typeof cur === "number" && limit !== null) {
      let pass = cur <= limit;
      if (!pass && b.alt && typeof now[b.alt.metric] === "number") pass = now[b.alt.metric] <= b.alt.max;
      ok = pass ? "ok" : b.informational ? "info" : "MISS";
    }
  }
  rows.push([key, fmt(base), fmt(cur), delta === null ? NONE : `${delta >= 0 ? "+" : ""}${delta.toFixed(1)}`, budget, ok]);
}
const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
for (const r of rows) console.log(r.map((c, i) => c.padEnd(widths[i])).join(" | "));
if (Object.keys(baseline).length === 0) console.log(`(no baseline at ${baselinePath})`);
process.exit(0);
