import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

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
};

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
