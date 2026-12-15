// node e2e/verify-index.mjs [--allow-partial]
// The judge of e2e/artifacts/phase-8/index.json: exits 1 naming the first offence, else prints
// `index verified: <n> files, <phases> phases, <tests> tests`. Screenshots are run output (git-ignored):
// one the index links is checked when it is on disk, and only counted when it is not.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ARTIFACTS = join(here, "artifacts");
const INDEX_DIR = join(ARTIFACTS, "phase-8");
const INDEX_JSON = join(INDEX_DIR, "index.json");
const PASSED = "passed";
const SKIPPED = "skipped";
const LIVE_PHASE = "live";
const allowPartial = process.argv.includes("--allow-partial");
const DEV_TARGET = "dev";
/** Open cross-phase dependencies (`phases.json` `pending`): an annotation naming a closed one fails. */
const OPEN_DEPENDENCIES = JSON.parse(readFileSync(join(here, "helpers", "phases.json"), "utf8")).pending ?? {};

/**
 * I5: the owner's identity must never reach a committed artifact (the writers redact it). Derived
 * here at verify time, never written into the repo: the login name as a whole token, the host
 * name, the home directory and this machine's temp dir (each plain and URL-encoded, both
 * spellings), and any per-user temp root.
 */
const realpathOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** A path plain and URL-encoded (`/` → `%2F`), the spellings `report.ts` `redactArtifactText` replaces. */
const pathSpellings = (p) => [p, encodeURIComponent(p)];
/** A name as a whole token: no letter or digit on either side (`\b` misses `<name>_x`). */
const wholeToken = (s, flags = "") => new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(s)}(?![A-Za-z0-9])`, flags);
const IDENTITY_PATTERNS = [
  ...new Set([homedir(), realpathOr(homedir()), tmpdir(), realpathOr(tmpdir())].filter((p) => p.length > 1).flatMap(pathSpellings)),
].map((p) => ({ what: "a home or temp path", re: new RegExp(escapeRegExp(p), "i") }));
IDENTITY_PATTERNS.push({ what: "a per-user temp root", re: /\/var\/folders\/|%2Fvar%2Ffolders%2F/i });
const ownerName = userInfo().username;
if (ownerName.length > 0) IDENTITY_PATTERNS.push({ what: "the owner's login name", re: wholeToken(ownerName) });
for (const h of new Set([hostname(), hostname().split(".")[0] ?? ""])) {
  if (h.length > 1) IDENTITY_PATTERNS.push({ what: "the machine's host name", re: wholeToken(h, "i") });
}

/**
 * What must never be in an artifact. Plain "token" is NOT an offence: usage evidence counts tokens and
 * phase 1's evidence names the token to prove it is absent from argv. The rule is by context:
 * - the variable's name `AFTERMATH_TOKEN`;
 * - a key or assignment whose name contains token / secret / password / authorization / api key,
 *   followed by a value run of 32+ base64url or hex characters (the server token is 64 hex);
 * - a CLI flag `--token <run of 32+>` or `--token=<run>` (space or `=`);
 * - a bare array element that is a 64-hex string (`["...", "<64 hex>"]`), the server token's exact shape;
 * - `Bearer <run of 32+>`;
 * - a `?token=` / `&token=` URL parameter with a 16+ run.
 */
const RUN = "[A-Za-z0-9_\\-+/=.]{32,}";
const SECRET_PATTERNS = [
  /AFTERMATH_TOKEN/i,
  new RegExp(`(token|secret|password|authorization|api[_-]?key)[\\w-]*["'\\s]*[:=]\\s*["']?${RUN}`, "i"),
  new RegExp(`--[\\w-]*(token|secret|password|api[_-]?key)[\\w-]*[\\s=]+["']?${RUN}`, "i"),
  /[[,]\s*["'][0-9a-f]{64}["']\s*[\],]/i,
  new RegExp(`Bearer\\s+${RUN}`, "i"),
  /[?&]token=[A-Za-z0-9_\-+/=.]{16,}/i,
];

/**
 * Host-load samples (any object with a `cpuPct`) carry only `cpuPct` and `owner: "ours" | "other"`:
 * a process name of the owner's other apps must never reach a committed artifact. Returns the
 * JSON path of the first offending sample, or null. The name itself is never printed.
 */
const LOAD_SAMPLE_KEYS = new Set(["cpuPct", "owner"]);
const LOAD_OWNERS = new Set(["ours", "other"]);
const foreignProcessName = (text) => {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const walk = (node, path) => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = walk(node[i], `${path}[${i}]`);
        if (hit !== null) return hit;
      }
      return null;
    }
    if (node === null || typeof node !== "object") return null;
    if ("cpuPct" in node) {
      const extra = Object.keys(node).some((k) => !LOAD_SAMPLE_KEYS.has(k));
      if (extra || ("owner" in node && !LOAD_OWNERS.has(node.owner))) return path || "$";
    }
    for (const [k, v] of Object.entries(node)) {
      const hit = walk(v, `${path}.${k}`);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(parsed, "");
};

const fail = (message) => {
  console.error(`index verification FAILED: ${message}`);
  process.exit(1);
};

if (!existsSync(INDEX_JSON)) fail(`${INDEX_JSON} does not exist`);
let index;
try {
  index = JSON.parse(readFileSync(INDEX_JSON, "utf8"));
} catch (error) {
  fail(`index.json is not valid JSON: ${error.message}`);
}

const linked = new Set();
let files = 0;
/** Screenshots the index links that are not on disk: run output, never committed (a fresh checkout has none). */
let screenshotsNotOnDisk = 0;
const check = (entry, what, { runOutput = false } = {}) => {
  if (entry === null || typeof entry !== "object" || typeof entry.path !== "string" || typeof entry.sha256 !== "string") {
    fail(`${what} is not a { path, sha256 } link`);
  }
  const full = resolve(INDEX_DIR, entry.path);
  if (runOutput && !existsSync(full)) {
    screenshotsNotOnDisk += 1;
    return;
  }
  if (!existsSync(full) || !statSync(full).isFile()) fail(`${what}: linked file is missing: ${entry.path}`);
  const actual = createHash("sha256").update(readFileSync(full)).digest("hex");
  if (actual !== entry.sha256) fail(`${what}: sha256 differs for ${entry.path}`);
  linked.add(full);
  files += 1;
};

if (index.run?.valid !== true && !allowPartial) {
  const r = index.run ?? {};
  const why = r.partial
    ? "partial run (a file or grep filter was used)"
    : r.slept?.length > 0
      ? "the host slept"
      : r.sleepCheck === "unavailable"
        ? "the power log could not be read (the run cannot show it stayed awake)"
        : r.exitCode !== 0
          ? `exit code ${r.exitCode}`
          : "run.valid is false";
  fail(`run is not valid: ${why}`);
}
if (index.run?.sleepCheck === "unavailable" && !allowPartial) fail("run is not valid: the power log could not be read");

// I3: the tested package, the HEAD the stale guard accepted and the index agree, all clean.
{
  const r = index.run ?? {};
  // A dev-target run checks the package too when its stale guard ran: global-setup runs it on the
  // dev target only for a run that launches the probe, so such an index tested a package.
  const devLaunchedProbe = r.target === DEV_TARGET && typeof r.setupHead === "string" && r.setupHead !== "";
  if (r.target !== DEV_TARGET || devLaunchedProbe) {
    const build = index.app?.build;
    if (build === null || build === undefined) fail("the index records no package build stamp for a packaged/payload run");
    if (typeof r.setupHead !== "string" || r.setupHead === "") fail("the index records no HEAD accepted by the stale guard");
    if (r.commit !== r.setupHead) fail(`run.commit ${r.commit} is not the HEAD the stale guard accepted (${r.setupHead})`);
    if (build.commit !== r.commit) fail(`the package was stamped at ${build.commit}, the run tested ${r.commit}`);
    if (build.dirty !== false) fail("the package was built from a dirty work tree");
    if (r.dirty !== false) fail("the work tree was dirty when the run was indexed");
    if (r.target === "packaged" || devLaunchedProbe || (index.phases ?? []).some((p) => p.phase === "phase-8" && !p.missing)) {
      if (typeof index.app?.probe?.asarSha256 !== "string") fail("the index records no proven probe (index.app.probe)");
    }
  }
}

let tests = 0;
let pendingSkips = 0;
/** `"<phase>/<task>: <reason>"`, e.g. `phase-9/T5: the account RPCs are not wired yet`. */
const PENDING_DESCRIPTION = /^[\w.-]+\/[\w.-]+: \S/;
/**
 * Every `pending-dependency` annotation, on a skipped OR a passed test (a passed test with an unrun
 * block is "passed with pending blocks", never a plain pass): the description has the form above,
 * the hashed report.json record says the same (the index alone could be hand-edited), and the
 * dependency it names is still open in phases.json `pending`.
 */
const checkPendingAnnotations = (phase, t, expectedStatus) => {
  const what = `${phase.phase}/${t.test}`;
  const described = Array.isArray(t.pendingDependencies) ? t.pendingDependencies : [];
  for (const d of described) {
    if (typeof d !== "string" || !PENDING_DESCRIPTION.test(d)) fail(`${what}: pending-dependency "${d}" is not "<phase>/<task>: <reason>"`);
    const dependency = d.slice(0, d.indexOf(":"));
    if (OPEN_DEPENDENCIES[dependency] !== true) fail(`${what}: pending-dependency "${dependency}" is not open (phases.json pending): the block must run now`);
  }
  const records = JSON.parse(readFileSync(resolve(INDEX_DIR, phase.report), "utf8"));
  const record = Array.isArray(records) ? records.find((r) => r.test === t.test) : undefined;
  if (record?.status !== expectedStatus || JSON.stringify(record.pendingDependencies ?? []) !== JSON.stringify(described)) {
    fail(`${what}: the index's pending-dependency does not match report.json`);
  }
  return described;
};
let passedWithPending = 0;
/**
 * A skip outside the live phase passes ONLY as a pending dependency:
 * - the index entry carries a `pending-dependency` description of the form above, and the hashed
 *   report.json record says the same (the index alone could be hand-edited);
 * - one of its hashed evidence files records `pendingDependency.skippedBeforeAnySpawn: true` with
 *   no turn sent, no listener connection and no `claude` process below the server.
 * Every other skip fails.
 */
const pendingSkipOrFail = (phase, t) => {
  const what = `${phase.phase}/${t.test} is skipped`;
  const described = Array.isArray(t.pendingDependencies) ? t.pendingDependencies : [];
  if (described.length === 0) fail(`${what}, not passed (no pending-dependency annotation)`);
  checkPendingAnnotations(phase, t, SKIPPED);
  const proven = t.evidence.some((e) => {
    try {
      const p = JSON.parse(readFileSync(resolve(INDEX_DIR, e.path), "utf8"))?.pendingDependency;
      return p?.skippedBeforeAnySpawn === true && p.turnsSent === 0 && p.listenerConnections === 0 && p.claudeDescendants === 0;
    } catch {
      return false;
    }
  });
  if (!proven) fail(`${what}: no evidence that the skip came before any spawn`);
};
for (const phase of index.phases ?? []) {
  if (phase.missing === true) {
    if (allowPartial) continue;
    fail(`phase ${phase.phase} is missing (no report.json)`);
  }
  check({ path: phase.report, sha256: phase.reportSha256 }, `${phase.phase} report`);
  if (phase.perf) check(phase.perf, `${phase.phase} perf`);
  for (const t of phase.tests) {
    tests += 1;
    const live = phase.phase === LIVE_PHASE;
    for (const s of t.screenshots) check(s, `${phase.phase}/${t.test} screenshot`, { runOutput: true });
    for (const e of t.evidence) check(e, `${phase.phase}/${t.test} evidence`);
    if (t.status === PASSED) {
      if (checkPendingAnnotations(phase, t, PASSED).length > 0) passedWithPending += 1;
      continue;
    }
    if (live && t.status === SKIPPED) continue;
    if (t.status !== SKIPPED) fail(`${phase.phase}/${t.test} is ${t.status}, not passed`);
    pendingSkipOrFail(phase, t);
    pendingSkips += 1;
  }
  for (const s of phase.otherScreenshots ?? []) check(s, `${phase.phase} screenshot`, { runOutput: true });
  for (const f of phase.otherFiles ?? []) check(f, `${phase.phase} file`);
}
if (!allowPartial && (index.phases ?? []).length === 0) fail("the index lists no phases");

if (index.perfComparison) {
  check(index.perfComparison, "perf comparison");
  const rows = JSON.parse(readFileSync(join(INDEX_DIR, index.perfComparison.path), "utf8")).rows ?? [];
  for (const r of rows) {
    const name = `${r.phase}/${r.test}.${r.metric}`;
    if (r.ok === false && r.informational !== true) fail(`perf MISS: ${name} = ${r.value} over ${r.budget}`);
    // A partial run (never valid) may lack a cross-phase input; a full run may not.
    if (r.ok === "NULL" && !allowPartial) fail(`perf NULL: ${name} was not measured or has no budget`);
    if (r.ok === "UNKNOWN-SHAPE") fail(`perf UNKNOWN-SHAPE: ${name}`);
  }
} else if (!allowPartial) {
  fail("the index has no perf comparison");
}

// Walk every phase dir: an unlinked PNG is evidence nobody can find, a secret is a leak.
for (const dir of readdirSync(ARTIFACTS)) {
  const full = join(ARTIFACTS, dir);
  if (!statSync(full).isDirectory()) continue;
  for (const f of readdirSync(full)) {
    const file = join(full, f);
    if (!statSync(file).isFile()) continue;
    if (f.endsWith(".png") && !linked.has(file)) fail(`PNG is not linked from the index: ${dir}/${f}`);
    if (f.endsWith(".json") || f.endsWith(".html")) {
      const text = readFileSync(file, "utf8");
      const hit = SECRET_PATTERNS.find((p) => p.test(text));
      if (hit) fail(`${dir}/${f} matches ${hit} (a token must never reach an artifact)`);
      // The pattern is never printed: it would carry the very identity it guards.
      const identity = IDENTITY_PATTERNS.find((p) => p.re.test(text));
      if (identity) fail(`${dir}/${f} holds ${identity.what} (artifacts are redacted at write time)`);
      if (f.endsWith(".json")) {
        const where = foreignProcessName(text);
        if (where !== null) fail(`${dir}/${f} names a process at ${where} (host load is recorded as ours/other only)`);
      }
    }
  }
}

console.log(`index verified: ${files} files, ${(index.phases ?? []).filter((p) => !p.missing).length} phases, ${tests} tests${pendingSkips > 0 ? `, ${pendingSkips} pending-dependency skip(s)` : ""}${passedWithPending > 0 ? `, ${passedWithPending} passed with pending blocks` : ""}${screenshotsNotOnDisk > 0 ? `, ${screenshotsNotOnDisk} linked screenshot(s) not on disk (run output)` : ""}`);
