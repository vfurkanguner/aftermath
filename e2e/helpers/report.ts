import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
};

/** The annotation type of a skip that waits on another phase's task. */
export const PENDING_DEPENDENCY = "pending-dependency";

/** The running test's `pending-dependency` descriptions; empty outside a test. */
function pendingDependenciesOfCurrentTest(): string[] {
  try {
    return playwrightTest
      .info()
      .annotations.filter((a) => a.type === PENDING_DEPENDENCY && typeof a.description === "string")
      .map((a) => a.description!);
  } catch {
    return [];
  }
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
    await page.screenshot({ path: join(artifactDir, file) });
    shots.set(test, [...(shots.get(test) ?? []), `artifacts/${phase}/${file}`]);
  }

  /** Writes `<test>.json` next to the screenshots. Never put the token in `data`. */
  function evidence(test: string, data: unknown): void {
    mkdirSync(artifactDir, { recursive: true });
    const file = `${test}.json`;
    writeFileSync(join(artifactDir, file), JSON.stringify(data, null, 2) + "\n");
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
    appendFileSync(recordsFile, JSON.stringify(rec) + "\n");
  }

  function writeReport(): void {
    mkdirSync(artifactDir, { recursive: true });
    const records = existsSync(recordsFile)
      ? readFileSync(recordsFile, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l))
      : [];
    writeFileSync(join(artifactDir, "report.json"), JSON.stringify(records, null, 2) + "\n");
  }

  return { screenshot, evidence, record, hasScreenshot, writeReport, artifactDir };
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
  writeFileSync(tmp, JSON.stringify(all, null, 2) + "\n");
  renameSync(tmp, file);
}
