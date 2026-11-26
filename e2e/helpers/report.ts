import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";

const here = dirname(fileURLToPath(import.meta.url));
export const ARTIFACT_DIR = resolve(here, "../artifacts/phase-1");

export type TestRecord = {
  test: string;
  status: string;
  durationMs: number;
  screenshots: string[];
  /** JSON evidence files for process-level tests (status codes, lsof lines, scan counts). */
  evidence: string[];
};

// Workers restart after a failed test, so records live on disk, not in memory.
const RECORDS_FILE = resolve(here, "../test-results/phase-1-records.jsonl");
const shots = new Map<string, string[]>();
const evidenceFiles = new Map<string, string[]>();

export async function screenshot(page: Page, testName: string): Promise<void> {
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const file = `${testName}.png`;
  await page.screenshot({ path: join(ARTIFACT_DIR, file) });
  shots.set(testName, [...(shots.get(testName) ?? []), `artifacts/phase-1/${file}`]);
}

/** Writes `<test>.json` next to the screenshots. Never put the token in `data`. */
export function evidence(testName: string, data: unknown): void {
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const file = `${testName}.json`;
  writeFileSync(join(ARTIFACT_DIR, file), JSON.stringify(data, null, 2) + "\n");
  evidenceFiles.set(testName, [`artifacts/phase-1/${file}`]);
}

export function resetRecords(): void {
  rmSync(RECORDS_FILE, { force: true });
}

export function hasScreenshot(test: string): boolean {
  return existsSync(join(ARTIFACT_DIR, `${test}.png`));
}

export function record(test: string, status: string, durationMs: number): void {
  mkdirSync(dirname(RECORDS_FILE), { recursive: true });
  const rec: TestRecord = {
    test,
    status,
    durationMs,
    screenshots: shots.get(test) ?? [],
    evidence: evidenceFiles.get(test) ?? [],
  };
  appendFileSync(RECORDS_FILE, JSON.stringify(rec) + "\n");
}

export function writeReport(): void {
  mkdirSync(ARTIFACT_DIR, { recursive: true });
  const records = existsSync(RECORDS_FILE)
    ? readFileSync(RECORDS_FILE, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
  writeFileSync(join(ARTIFACT_DIR, "report.json"), JSON.stringify(records, null, 2) + "\n");
}
