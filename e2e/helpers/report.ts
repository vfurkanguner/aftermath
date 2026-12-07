import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test as playwrightTest, type Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));

/** Playwright's status of a test that was skipped (a live test without its opt-in); the index counts it apart. */
export const SKIPPED_STATUS = "skipped";

export type TestRecord = {
  test: string;
  /** Playwright's `TestInfo.status`: `passed`, `failed`, `timedOut`, `interrupted` or `skipped`. */
  status: string;
  durationMs: number;
  screenshots: string[];
  /** JSON evidence files for process-level tests (status codes, lsof lines, log lines). */
  evidence: string[];
  /**
   * The test's `pending-dependency` annotations (`"<phase>/<task>: <reason>"`): a skip that waits on
   * another phase's task. `verify-index.mjs` accepts a non-live skip only with one of these AND
   * evidence that the skip came before any spawn.
   */
  pendingDependencies?: string[];
  /**
   * The test's `owner-check` annotations: something the test could not judge on this machine and
   * left to the owner (the spec's owner checks). `run.mjs` lists them in the run summary.
   */
  ownerChecks?: string[];
};

/** The annotation type of a check left to the owner (listed in the run summary). */
export const OWNER_CHECK = "owner-check";

/** The annotation type of a skip that waits on another phase's task. */
export const PENDING_DEPENDENCY = "pending-dependency";

/**
 * The tag of a test that records or asserts a perf budget, or any timing or leak metric
 * (`test("name", { tag: PERF_TAG }, fn)`). `vp run e2e` runs such tests in the serial perf lane
 * (one worker, behind the load gate, after the parallel functional lane has exited); every other
 * test runs in the parallel functional lane, where timings are noise.
 */
export const PERF_TAG = "@perf";
/** `PERF_TAG` as Playwright's grep sees it (the title with its tags). */
export const PERF_TAG_GREP = /@perf(?![\w-])/;
const BUDGETS_FILE = resolve(here, "../perf/budgets.json");

/**
 * The lane guard: every perf helper (a budget read, a perf.json/comparison writer, a frame, long-
 * task, heap, listener, CPU or process-load sampler) calls this first. Inside a test without the
 * `@perf` tag it throws, so a perf test can never slip into the parallel lane and measure noise.
 * Outside a test (global setup, a script) it does nothing.
 */
export function assertPerfTagged(helper: string): void {
  let info: ReturnType<typeof playwrightTest.info>;
  try {
    info = playwrightTest.info();
  } catch {
    return;
  }
  if (!info.tags.includes(PERF_TAG)) {
    throw new Error(
      `"${info.title}" calls the perf helper ${helper} but is not tagged ${PERF_TAG}: give it { tag: "${PERF_TAG}" } so it runs in the serial perf lane`,
    );
  }
}

/** `e2e/perf/budgets.json`, parsed. The one reader of the budgets (perf-tagged tests only). */
export function readBudgetsFile(): Record<string, unknown> {
  assertPerfTagged("readBudgetsFile");
  return JSON.parse(readFileSync(BUDGETS_FILE, "utf8")) as Record<string, unknown>;
}

/** The running test's annotations of `type` (their descriptions); empty outside a test. */
function annotationsOfCurrentTest(type: string): string[] {
  try {
    return playwrightTest
      .info()
      .annotations.filter((a) => a.type === type && typeof a.description === "string")
      .map((a) => a.description!);
  } catch {
    return [];
  }
}

/** The running test's `pending-dependency` descriptions; empty outside a test. */
const pendingDependenciesOfCurrentTest = (): string[] => annotationsOfCurrentTest(PENDING_DEPENDENCY);

/** The fill of a masked region in a screenshot: the dark surface token, so PNGs stay dark. */
const SCREENSHOT_MASK_COLOR = "#232323";

/** I5: what replaces the owner's identity in a committed artifact. */
export const REDACTED = { tmp: "<tmp>", varFolders: "<var-folders>", home: "<home>", user: "<user>", host: "<host>" } as const;
/** Any macOS per-user temp root (`/var/folders/<xx>/<id>`), with or without `/private`. */
const VAR_FOLDERS = /(?:\/private)?\/var\/folders\/[^/\s"'<>]+\/[^/\s"'<>]+/g;
/** The same root URL-encoded (`%2Fvar%2Ffolders%2F…`), as a `file:` URL or a query parameter carries it. */
const VAR_FOLDERS_ENCODED = /(?:%2Fprivate)?%2Fvar%2Ffolders%2F[^%\s"'<>/]+%2F[^%\s"'<>/]+/gi;
/**
 * A name as a whole token: no letter or digit on either side. `\b` would miss `<user>_x`
 * (underscore is a word character), so the boundary is spelled out.
 */
const wholeToken = (s: string, flags: string): RegExp =>
  new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(s)}(?![A-Za-z0-9])`, flags);
/** A path in every spelling an artifact can carry it: plain and URL-encoded (`/` → `%2F`, either case). */
const pathSpellings = (p: string): string[] => {
  const encoded = encodeURIComponent(p);
  return [...new Set([p, encoded, encoded.replace(/%2F/g, "%2f")])];
};
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const realpathOr = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * I5: an artifact is redacted when it is written, never after: this run's temp dir (both spellings),
 * any other per-user temp root, the owner's home (each plain and URL-encoded), the machine's host
 * name and the owner's login name (as a whole token, `_` included as a boundary) become stable
 * placeholders. `verify-index.mjs` fails on any of them that is left.
 */
export function redactArtifactText(text: string): string {
  const byLength = (list: string[]): string[] => [...new Set(list)].sort((a, b) => b.length - a.length);
  const tmps = byLength([realpathOr(tmpdir()), tmpdir(), `/private${tmpdir()}`].flatMap(pathSpellings));
  let out = text;
  for (const t of tmps) out = out.split(t).join(REDACTED.tmp);
  out = out.replace(VAR_FOLDERS, REDACTED.varFolders).replace(VAR_FOLDERS_ENCODED, REDACTED.varFolders);
  for (const h of byLength([realpathOr(homedir()), homedir()].flatMap(pathSpellings))) out = out.split(h).join(REDACTED.home);
  const host = hostname();
  for (const h of byLength([host, host.split(".")[0] ?? ""].filter((h) => h.length > 1))) out = out.replace(wholeToken(h, "gi"), REDACTED.host);
  const user = userInfo().username;
  if (user.length > 0) out = out.replace(wholeToken(user, "g"), REDACTED.user);
  return out;
}

/** Writes `data` as pretty JSON, redacted (every committed JSON artifact goes through this). */
export function writeArtifactJson(path: string, data: unknown): void {
  writeFileSync(path, redactArtifactText(JSON.stringify(data, null, 2)) + "\n");
}

export const artifactDirOf = (phase: string): string => resolve(here, "../artifacts", phase);
// Workers restart after a failed test, so records live on disk, not in memory.
const recordsFileOf = (phase: string): string =>
  resolve(here, "../test-results", `${phase}-records.jsonl`);

/** Drops a phase's records and clears its artifact dir: stale files would pass for fresh evidence. */
export function resetPhase(phase: string): void {
  rmSync(recordsFileOf(phase), { force: true });
  const dir = artifactDirOf(phase);
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) rmSync(join(dir, f), { recursive: true, force: true });
}

export function createReporter(phase: string) {
  const artifactDir = artifactDirOf(phase);
  const recordsFile = recordsFileOf(phase);
  const shots = new Map<string, string[]>();
  const evidenceFiles = new Map<string, string[]>();

  /** `<test>.png`, or `<test>--<step>.png` for one step of a multi-step test. */
  async function screenshot(page: Page, test: string, step?: string): Promise<void> {
    mkdirSync(artifactDir, { recursive: true });
    const file = step === undefined ? `${test}.png` : `${test}--${step}.png`;
    // I5 for pixels: any element showing a path of the owner's real home (a scripted echo of the
    // sandbox policy lists the OS account's ~/.claude and PATH dirs) is masked in the PNG.
    const homes = [...new Set([homedir(), realpathOr(homedir())])].filter((h) => h.length > 1);
    // Only when such text is on screen: Playwright's mask installs its own overlay (with event
    // listeners) in the page, which a leak test measuring the page's listeners would count.
    const candidates = homes.map((h) => page.getByText(h, { exact: false }));
    const mask = [];
    for (const l of candidates) if ((await l.count()) > 0) mask.push(l);
    await page.screenshot({ path: join(artifactDir, file), ...(mask.length > 0 ? { mask, maskColor: SCREENSHOT_MASK_COLOR } : {}) });
    shots.set(test, [...(shots.get(test) ?? []), `artifacts/${phase}/${file}`]);
  }

  /**
   * A screenshot of something that is not a page (a simulator's screen, iPhone M6): `write` puts
   * the PNG at the path it is given, `<test>--<step>.png`, linked like `screenshot`'s.
   */
  function screenshotWith(test: string, step: string, write: (path: string) => void): void {
    mkdirSync(artifactDir, { recursive: true });
    const file = `${test}--${step}.png`;
    write(join(artifactDir, file));
    shots.set(test, [...(shots.get(test) ?? []), `artifacts/${phase}/${file}`]);
  }

  /** Writes `<test>.json` next to the screenshots. Never put the token in `data`. */
  function evidence(test: string, data: unknown): void {
    mkdirSync(artifactDir, { recursive: true });
    const file = `${test}.json`;
    writeArtifactJson(join(artifactDir, file), data);
    evidenceFiles.set(test, [`artifacts/${phase}/${file}`]);
  }

  function hasScreenshot(test: string): boolean {
    return (shots.get(test)?.length ?? 0) > 0 || existsSync(join(artifactDir, `${test}.png`));
  }

  function record(test: string, status: string, durationMs: number): void {
    mkdirSync(dirname(recordsFile), { recursive: true });
    const rec: TestRecord = {
      test,
      status,
      durationMs,
      screenshots: shots.get(test) ?? [],
      evidence: evidenceFiles.get(test) ?? [],
    };
    const pending = pendingDependenciesOfCurrentTest();
    if (pending.length > 0) rec.pendingDependencies = pending;
    const ownerChecks = annotationsOfCurrentTest(OWNER_CHECK);
    if (ownerChecks.length > 0) rec.ownerChecks = ownerChecks;
    // One line per append: parallel workers append to the same file (O_APPEND keeps lines whole).
    appendFileSync(recordsFile, JSON.stringify({ ...rec, ...orderOfCurrentTest() }) + "\n");
  }

  return { screenshot, screenshotWith, evidence, record, hasScreenshot, writeReport: () => writePhaseReport(phase), artifactDir };
}

/** Where a record sorts: its spec file, then its line (the serial run's order). Never in report.json. */
type RecordOrder = { orderFile?: string; orderLine?: number };
const ORDER_KEYS = ["orderFile", "orderLine"] as const;

function orderOfCurrentTest(): RecordOrder {
  try {
    const info = playwrightTest.info();
    return { orderFile: info.file.split("/").pop() ?? info.file, orderLine: info.line };
  } catch {
    return {};
  }
}

/**
 * Writes `artifacts/<phase>/report.json` from the phase's records, in the order the serial run
 * wrote them (spec file name, then line), whichever lane or worker ran each test. A spec's
 * `afterAll` calls it, and the global teardown calls it once more for every phase with records,
 * after every worker has exited, so the last write holds every record of both lanes. The write is
 * a temp file and a rename: two workers writing at once never leave half a file.
 */
export function writePhaseReport(phase: string): void {
  const recordsFile = recordsFileOf(phase);
  const artifactDir = artifactDirOf(phase);
  mkdirSync(artifactDir, { recursive: true });
  const lines = existsSync(recordsFile) ? readFileSync(recordsFile, "utf8").split("\n").filter(Boolean) : [];
  const records = lines
    .map((l) => JSON.parse(l) as TestRecord & RecordOrder)
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const fa = a.r.orderFile ?? "";
      const fb = b.r.orderFile ?? "";
      if (fa !== fb) return fa < fb ? -1 : 1;
      return (a.r.orderLine ?? 0) - (b.r.orderLine ?? 0) || a.i - b.i;
    })
    .map(({ r }) => {
      const out: Record<string, unknown> = { ...r };
      for (const k of ORDER_KEYS) delete out[k];
      return out;
    });
  const file = join(artifactDir, "report.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeArtifactJson(tmp, records);
  renameSync(tmp, file);
}

/** Every phase with a records file this run (the global teardown rewrites their reports). */
export function phasesWithRecords(phases: readonly string[]): string[] {
  return phases.filter((p) => existsSync(recordsFileOf(p)));
}

/** One metric in a phase's `perf.json`: `compare.mjs` normalises it to a `{ test, metric, … }` row. */
export type PerfMetric = { value: number | null; budget: number | null; ok: boolean; hard: boolean; informational?: true };
type PerfTestEntry = { recordedAt: string; metrics: Record<string, PerfMetric>; measured: Record<string, unknown> };

/**
 * The one ok-policy of every phase-8 perf writer: an informational metric is always ok; a missing
 * (null) value is NOT ok (never a silent pass); else `value <= budget`. `force` (a test's own
 * verdict, e.g. a miss whose value is still recorded) wins.
 */
export function perfOk(value: number | null | undefined, budget: number | null, informational = false, force?: boolean): boolean {
  if (force !== undefined) return force;
  if (informational) return true;
  if (value === null || value === undefined || budget === null) return false;
  return value <= budget;
}

/**
 * The ONE writer of `artifacts/<phase>/perf.json` (phase 8: the minors and packaged specs share
 * it). Shape: `{ [test]: { recordedAt, metrics: { [metric]: PerfMetric }, measured } }`. It merges
 * by test and then by metric key into whatever the file holds (never replaces the file), and
 * writes through a temp file + rename so a reader never sees half a file.
 */
export function mergePerf(phase: string, test: string, metrics: Record<string, PerfMetric>, measured: Record<string, unknown> = {}): void {
  assertPerfTagged("mergePerf");
  const file = join(artifactDirOf(phase), "perf.json");
  mkdirSync(dirname(file), { recursive: true });
  const before = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown) : {};
  if (typeof before !== "object" || before === null || Array.isArray(before)) {
    throw new Error(`${phase}/perf.json is not the per-test object shape`);
  }
  const all = before as Record<string, PerfTestEntry>;
  const old = all[test];
  all[test] = {
    recordedAt: new Date().toISOString(),
    metrics: { ...(old?.metrics ?? {}), ...metrics },
    measured: { ...(old?.measured ?? {}), ...measured },
  };
  const tmp = `${file}.${process.pid}.tmp`;
  writeArtifactJson(tmp, all);
  renameSync(tmp, file);
}
