// node e2e/report-index.mjs '<run json>'
// Writes e2e/artifacts/phase-8/{index.json,index.html}: one linked, hashed table of contents for
// every phase's artifacts, plus the perf comparison. `run.mjs` calls it after every Playwright
// run, failed or not. `verify-index.mjs` is the judge; this file only records what is on disk.
//
// Every path inside index.json is relative to e2e/artifacts/phase-8/, where the index lives, so
// the same strings are the `href`s of index.html.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { extractFile } from "@electron/asar";
import { worktreeDirty } from "../scripts/package.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const ARTIFACTS = join(here, "artifacts");
const INDEX_DIR = join(ARTIFACTS, "phase-8");
const INDEX_JSON = join(INDEX_DIR, "index.json");
const INDEX_HTML = join(INDEX_DIR, "index.html");
const COMPARISON = join(INDEX_DIR, "perf-comparison.json");
const COMPARE_SCRIPT = join(here, "perf", "compare.mjs");
const { phases: PHASES } = JSON.parse(readFileSync(join(here, "helpers", "phases.json"), "utf8"));
const APP_PATH = join(root, "apps/desktop/release/mac-arm64/Aftermath.app");
/** The hiding proof the packaged tests ran under (`e2e/helpers/target.ts` PROBE_HIDING_PROOF). */
const PROBE_HIDING_PROOF = join(here, ".packaged", "hiding-proof.json");
const ASAR = join(APP_PATH, "Contents/Resources/app.asar");
const REPORT = "report.json";
const PERF = "perf.json";
/** Files of the phase-8 directory that are the index itself, never a phase's evidence. */
const INDEX_FILES = new Set(["index.json", "index.html", "perf-comparison.json"]);
const PASSED = "passed";
const SKIPPED = "skipped";
const BYTES_PER_KB = 1024;
const BYTES_PER_GB = 1024 ** 3;
const MEM_DECIMALS = 1;
/** Playwright options that select a subset of tests, with or without a value. */
const FILTER_FLAGS = /^(-g|--grep|--grep-invert|--last-failed|--only-changed|--shard|--repeat-each|--project)(=|$)/;

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const rel = (path) => relative(INDEX_DIR, path).split(sep).join("/");
const link = (path) => ({ path: rel(path), sha256: sha256(path) });
const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
};
const git = (...args) => {
  try {
    return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

const run = (() => {
  try {
    return JSON.parse(process.argv[2] ?? "{}");
  } catch {
    return {};
  }
})();
const runArgs = Array.isArray(run.args) ? run.args : [];
const target = typeof run.target === "string" ? run.target : "payload";

const SPEC_SUFFIX = ".spec.ts";
/** `phase-4b-db.spec.ts` → "phase-4b": the longest registered phase the file's stem is or starts with `<phase>-`. */
const phaseOfSpec = (name) => {
  const stem = name.slice(0, -SPEC_SUFFIX.length);
  return PHASES.filter((p) => stem === p || stem.startsWith(`${p}-`)).sort((a, b) => b.length - a.length)[0] ?? null;
};
const specFiles = readdirSync(here).filter((name) => name.endsWith(SPEC_SUFFIX));
const fileFilters = runArgs.filter((a) => !a.startsWith("-"));
/** Playwright reads every positional argument as a case-insensitive regex over the spec file's path. */
const selected = (name) =>
  fileFilters.length === 0 ||
  fileFilters.some((f) => {
    const path = join(here, name);
    try {
      return new RegExp(f, "i").test(path);
    } catch {
      return path.includes(f);
    }
  });
/** Spec files the file filters left out: only specs of phases not (yet) in phases.json may be among them in a full run. */
const excludedSpecs = specFiles.filter((name) => !selected(name));
/**
 * A run is partial when any test filter narrowed it, or a file filter left out any spec of a phase
 * in phases.json: only a run of every registered phase's every spec proves every phase. Leaving out
 * the spec of an unregistered phase (written test-first, not wired yet) does not narrow what the
 * index claims, and `excludedSpecs` records it.
 */
const partial =
  runArgs.some((a) => a.startsWith("-") && FILTER_FLAGS.test(a)) ||
  excludedSpecs.some((name) => phaseOfSpec(name) !== null);

function machine() {
  const sw = (() => {
    try {
      return execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
    } catch {
      return null;
    }
  })();
  const electron = (() => {
    try {
      const pkg = createRequire(join(root, "apps/desktop/package.json")).resolve("electron/package.json");
      return JSON.parse(readFileSync(pkg, "utf8")).version;
    } catch {
      return null;
    }
  })();
  return {
    cpu: cpus()[0]?.model ?? null,
    cores: cpus().length,
    memGb: Number((totalmem() / BYTES_PER_GB).toFixed(MEM_DECIMALS)),
    os: sw === null ? process.platform : `macOS ${sw} ${process.arch}`,
    electron,
    loadavg: { start: run.loadavgStart ?? null, end: run.loadavgEnd ?? null },
  };
}

/** `run.mjs` read it from global-setup: the HEAD the stale guard accepted (null when the guard did not run). */
const setupHead = typeof run.setupHead === "string" && run.setupHead !== "" ? run.setupHead : null;

function appInfo() {
  // A dev-target run whose stale guard ran (it launched the probe) tested a package: record it.
  if ((target === "dev" && setupHead === null) || !existsSync(ASAR)) {
    return { path: null, sizeBytes: null, asarSha256: null, build: null, probe: null };
  }
  let build = null;
  try {
    build = JSON.parse(extractFile(ASAR, "package.json").toString("utf8")).aftermathBuild ?? null;
  } catch {
    build = null;
  }
  let sizeBytes = null;
  try {
    sizeBytes = Number(execFileSync("du", ["-sk", APP_PATH], { encoding: "utf8" }).split(/\s+/)[0]) * BYTES_PER_KB;
  } catch {
    sizeBytes = null;
  }
  const proof = readJson(PROBE_HIDING_PROOF);
  const probe =
    typeof proof?.probeAsarSha256 === "string" ? { asarSha256: proof.probeAsarSha256, provenAt: proof.provenAt ?? null } : null;
  return { path: rel(APP_PATH), sizeBytes, asarSha256: sha256(ASAR), build, probe };
}

/** Every file under `dir`, one level deep (phase dirs are flat), sorted. */
const filesOf = (dir) => (existsSync(dir) ? readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile()).sort() : []);

function phaseEntry(phase) {
  const dir = join(ARTIFACTS, phase);
  const reportPath = join(dir, REPORT);
  const records = readJson(reportPath);
  if (!Array.isArray(records)) return { phase, missing: true, report: null, reportSha256: null, passed: 0, failed: 0, skipped: 0, tests: [], otherScreenshots: [], otherFiles: [], perf: null };

  const onDisk = filesOf(dir).filter((f) => !(phase === "phase-8" && INDEX_FILES.has(f)));
  const used = new Set([REPORT]);
  const names = records.map((r) => r.test).filter((t) => typeof t === "string");
  /** The test whose name is the longest prefix of `file`: `<test>.png`, `<test>--<step>.png`, `<test>.json`. */
  const ownerOf = (file) => {
    const stem = file.replace(/\.(png|json)$/, "");
    return names.filter((n) => stem === n || stem.startsWith(`${n}--`)).sort((a, b) => b.length - a.length)[0];
  };
  const tests = records.map((r) => {
    const own = onDisk.filter((f) => ownerOf(f) === r.test);
    const recorded = (list) => (Array.isArray(list) ? list.map((p) => basename(p)) : []);
    const png = [...new Set([...recorded(r.screenshots), ...own.filter((f) => f.endsWith(".png"))])].filter((f) => onDisk.includes(f));
    const json = [...new Set([...recorded(r.evidence), ...own.filter((f) => f.endsWith(".json") && f !== PERF)])].filter((f) => onDisk.includes(f));
    for (const f of [...png, ...json]) used.add(f);
    return {
      test: r.test,
      status: r.status,
      durationMs: r.durationMs ?? null,
      pendingDependencies: Array.isArray(r.pendingDependencies) ? r.pendingDependencies.filter((d) => typeof d === "string") : [],
      screenshots: png.sort().map((f) => link(join(dir, f))),
      evidence: json.sort().map((f) => link(join(dir, f))),
    };
  });
  const perf = onDisk.includes(PERF) ? link(join(dir, PERF)) : null;
  if (perf !== null) used.add(PERF);
  const rest = onDisk.filter((f) => !used.has(f));
  return {
    phase,
    missing: false,
    report: rel(reportPath),
    reportSha256: sha256(reportPath),
    passed: tests.filter((t) => t.status === PASSED).length,
    skipped: tests.filter((t) => t.status === SKIPPED).length,
    failed: tests.filter((t) => t.status !== PASSED && t.status !== SKIPPED).length,
    tests,
    otherScreenshots: rest.filter((f) => f.endsWith(".png")).map((f) => link(join(dir, f))),
    otherFiles: rest.filter((f) => !f.endsWith(".png")).map((f) => link(join(dir, f))),
    perf,
  };
}

const basename = (p) => p.split("/").pop();

// ---- build ---------------------------------------------------------------------------------

mkdirSync(INDEX_DIR, { recursive: true });
// The comparison is part of the index: compute it from the artifacts as they are now.
const compare = spawnSync(process.execPath, [COMPARE_SCRIPT], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
const comparisonRows = existsSync(COMPARISON) ? (readJson(COMPARISON)?.rows ?? []) : [];
const perfComparison = existsSync(COMPARISON)
  ? {
      ...link(COMPARISON),
      misses: comparisonRows.filter((r) => r.ok === false && r.informational !== true).length,
      nulls: comparisonRows.filter((r) => r.ok === "NULL").length,
      unknownShapes: comparisonRows.filter((r) => r.ok === "UNKNOWN-SHAPE").length,
    }
  : null;

const phases = PHASES.map(phaseEntry);
const slept = Array.isArray(run.slept) ? run.slept : [];
const exitCode = typeof run.exitCode === "number" ? run.exitCode : null;
const missingPhase = phases.some((p) => p.missing);
/** "ok", "not-mac" or "unavailable" (the power log could not be read: the run cannot show it stayed awake). */
const sleepCheck = typeof run.sleepCheck === "string" ? run.sleepCheck : "unavailable";
const dirty = (() => {
  try {
    return worktreeDirty();
  } catch {
    return true;
  }
})();
const index = {
  run: {
    // The commit the run tested: the HEAD the stale guard accepted, never a HEAD that moved later.
    commit: setupHead ?? git("rev-parse", "HEAD"),
    setupHead,
    headAtIndex: git("rev-parse", "HEAD"),
    dirty,
    target,
    args: runArgs,
    excludedSpecs,
    partial,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    slept,
    sleepCheck,
    exitCode,
    valid: !partial && slept.length === 0 && sleepCheck !== "unavailable" && exitCode === 0 && !missingPhase && compare.status === 0,
    machine: machine(),
    // run.mjs's two lanes (P10-R28): each lane's outcome, wall clock and load, and the load-gate wait.
    lanes: run.lanes ?? null,
  },
  app: appInfo(),
  phases,
  perfComparison,
};
writeFileSync(INDEX_JSON, JSON.stringify(index, null, 2) + "\n");

// ---- html ----------------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const CSS = `
:root{--bg:#0d0d0d;--sidebar:#121212;--surface:#1a1a1a;--surface-2:#232323;--border:#2a2a2a;--text:#ececec;--muted:#9b9b9b;--danger:#ef4444;--ok:#22c55e}
*{box-sizing:border-box}body{margin:0;padding:24px;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,system-ui,sans-serif}
a{color:var(--text)}h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:0}
section{background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:16px;margin:16px 0}
.muted{color:var(--muted)}.ok{color:var(--ok)}.bad{color:var(--danger)}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:8px;margin-top:12px}
.grid img{width:100%;height:100px;object-fit:cover;object-position:top;border:1px solid var(--border);border-radius:4px;background:var(--surface-2)}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:4px 8px;border-bottom:1px solid var(--border);font-variant-numeric:tabular-nums}
th{color:var(--muted);font-weight:500}.miss{color:#ef4444;font-weight:600}
`;
const run_ = index.run;
const sections = phases.map((p) => {
  if (p.missing) return `<section><h2>${esc(p.phase)} <span class="bad">missing: no report.json</span></h2></section>`;
  const shots = [...p.tests.flatMap((t) => t.screenshots), ...p.otherScreenshots];
  const thumbs = shots.map((s) => `<a href="${esc(s.path)}"><img loading="lazy" src="${esc(s.path)}" alt="${esc(s.path)}"></a>`).join("");
  return `<section><h2>${esc(p.phase)}</h2><p><span class="ok">${p.passed} passed</span> · <span class="${p.failed > 0 ? "bad" : "muted"}">${p.failed} failed</span> · <span class="muted">${p.skipped} skipped</span> · <a href="${esc(p.report)}">report.json</a>${p.perf ? ` · <a href="${esc(p.perf.path)}">perf.json</a>` : ""}</p><div class="grid">${thumbs}</div></section>`;
}).join("\n");
const perfRows = comparisonRows
  .map((r) => {
    const bad = (r.ok === false && r.informational !== true) || r.ok === "NULL" || r.ok === "UNKNOWN-SHAPE";
    const verdict = r.ok === true ? (r.informational ? "info" : "ok") : r.ok === false ? (r.informational ? "info" : "MISS") : r.ok;
    const cls = bad ? ' class="miss"' : "";
    const num = (v) => (typeof v === "number" ? String(Number(v.toFixed(3))) : "—");
    return `<tr${cls}><td>${esc(r.phase)}</td><td>${esc(r.test)}</td><td>${esc(r.metric)}</td><td>${num(r.value)}</td><td>${num(r.budget)}${r.H ? " H" : ""}</td><td>${esc(verdict)}</td></tr>`;
  })
  .join("\n");
/**
 * Tests that wait on another phase's task, listed at the top with their reasons: skipped ones, and
 * passed ones that left a block unrun ("passed with pending blocks"): neither reads as a plain pass.
 */
const pendingOf = (status) =>
  index.phases.flatMap((p) =>
    p.tests
      .filter((t) => (status === SKIPPED ? t.status === SKIPPED : t.status !== SKIPPED) && t.pendingDependencies.length > 0)
      .map((t) => ({ phase: p.phase, test: t.test, status: t.status, reasons: t.pendingDependencies })),
  );
const pendingSkips = pendingOf(SKIPPED);
const passedWithPending = pendingOf(PASSED);
const pendingList = (title, list) =>
  list.length === 0
    ? ""
    : `<section><h2 class="bad">${esc(title)} (${list.length})</h2><ul>${list
        .map((s) => `<li><b>${esc(s.phase)}/${esc(s.test)}</b> (${esc(s.status)}): ${esc(s.reasons.join("; "))}</li>`)
        .join("")}</ul></section>`;
const pendingHtml = pendingList("Pending-dependency skips", pendingSkips) + pendingList("Passed with pending blocks", passedWithPending);
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Aftermath E2E index</title><style>${CSS}</style></head>
<body>
<h1>Aftermath E2E index</h1>
<p class="muted">commit ${esc(run_.commit)}${run_.dirty ? " (dirty)" : ""} · target ${esc(run_.target)} · ${esc(run_.startedAt ?? "?")} to ${esc(run_.finishedAt ?? "?")}</p>
<p>${run_.valid ? '<span class="ok">valid run</span>' : '<span class="bad">INVALID run</span>'}${run_.partial ? ' · <span class="bad">partial</span>' : ""}${run_.slept.length > 0 ? ' · <span class="bad">host slept</span>' : ""}${run_.excludedSpecs.length > 0 ? ` · not run (unregistered phase): ${esc(run_.excludedSpecs.join(", "))}` : ""} · exit ${esc(run_.exitCode)} · <a href="index.json">index.json</a></p>
${pendingHtml}
${sections}
<section><h2>Perf comparison</h2>${perfComparison ? `<p class="muted"><a href="${esc(perfComparison.path)}">perf-comparison.json</a> · ${perfComparison.misses} misses · ${perfComparison.nulls} nulls · ${perfComparison.unknownShapes} unknown shapes</p>` : '<p class="bad">no comparison</p>'}
<table><thead><tr><th>phase</th><th>test</th><th>metric</th><th>value</th><th>budget</th><th>ok</th></tr></thead><tbody>
${perfRows}
</tbody></table></section>
</body></html>
`;
writeFileSync(INDEX_HTML, html);
console.log(`report index: ${phases.length} phases -> ${INDEX_JSON}${index.run.valid ? "" : " (run INVALID)"}`);
process.exit(index.run.valid || exitCode !== 0 || partial ? 0 : 1);
