import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";

/*
 * 2026-12-15 (Repo hygiene): e2e screenshots are run output. They are git-ignored and never
 * committed, while the JSON reports under e2e/artifacts stay tracked. This spec checks three things:
 * - the repo: no PNG is tracked under e2e/artifacts, a new one there is ignored, and a JSON report
 *   is not;
 * - `e2e/verify-index.mjs`: a screenshot the index links but that is not on disk (a fresh checkout)
 *   is counted, not fatal; one that is on disk is still hash-checked; a missing evidence file still
 *   fails;
 * - the board's e2e/artifacts restore (`scripts/board-e2e/artifacts.mjs`, as `scripts/board-e2e.mjs`
 *   drives it): a run that rewrote a JSON report and saved a screenshot leaves no tracked change
 *   once restored, and the screenshot copied into the report's results/ first (what the card's
 *   Tests tab shows) is still there.
 *
 * How it could fail: verify-index still demands every linked PNG, so a fresh checkout's index
 * fails; the restore leaves the run's screenshot or rewritten JSON behind as a change; .gitignore
 * stops ignoring screenshots (or starts ignoring the JSON reports).
 *
 * No app: the harness scripts are the change.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const GIT_ID = ["-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "-c", "commit.gpgsign=false"];
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const git = (cwd: string, ...args: string[]) => execFileSync("git", [...GIT_ID, ...args], { cwd, encoding: "utf8" });

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
};
test.afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

test("e2e screenshots are untracked run output; the JSON reports stay tracked", () => {
  const trackedPngs = git(ROOT, "ls-files", "--", "e2e/artifacts/*.png", "e2e/artifacts/**/*.png").trim();
  expect(trackedPngs).toBe("");
  // A screenshot a run saves is ignored; a JSON report beside it is not.
  const ignored = spawnSync("git", ["check-ignore", "-q", "--no-index", "e2e/artifacts/phase-1/some-run-shot.png"], { cwd: ROOT });
  expect(ignored.status).toBe(0);
  const report = spawnSync("git", ["check-ignore", "-q", "--no-index", "e2e/artifacts/phase-1/report.json"], { cwd: ROOT });
  expect(report.status).toBe(1);
  expect(git(ROOT, "ls-files", "--", "e2e/artifacts/*.json", "e2e/artifacts/**/*.json").trim()).not.toBe("");
});

/** A copy of verify-index beside a synthetic `artifacts/` tree (the script reads paths beside itself). */
function verifyIndexSandbox() {
  const dir = tempDir("verify-index-");
  const e2e = join(dir, "e2e");
  mkdirSync(join(e2e, "helpers"), { recursive: true });
  copyFileSync(join(ROOT, "e2e/verify-index.mjs"), join(e2e, "verify-index.mjs"));
  copyFileSync(join(ROOT, "e2e/helpers/phases.json"), join(e2e, "helpers/phases.json"));
  const phaseDir = join(e2e, "artifacts", "phase-1");
  mkdirSync(phaseDir, { recursive: true });
  mkdirSync(join(e2e, "artifacts", "phase-8"), { recursive: true });
  const reportText = `${JSON.stringify([{ test: "shell-renders", status: "passed" }])}\n`;
  writeFileSync(join(phaseDir, "report.json"), reportText);
  const evidenceText = `${JSON.stringify({ ok: true })}\n`;
  writeFileSync(join(phaseDir, "shell-renders.json"), evidenceText);
  const shot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const writeIndex = (screenshots: { path: string; sha256: string }[], evidence = [{ path: "../phase-1/shell-renders.json", sha256: sha256(evidenceText) }]) =>
    writeFileSync(
      join(e2e, "artifacts", "phase-8", "index.json"),
      `${JSON.stringify({
        run: { valid: true, target: "dev", exitCode: 0 },
        phases: [
          {
            phase: "phase-1",
            report: "../phase-1/report.json",
            reportSha256: sha256(reportText),
            tests: [{ test: "shell-renders", status: "passed", screenshots, evidence }],
            otherScreenshots: [],
            otherFiles: [],
          },
        ],
      })}\n`,
    );
  const run = () => spawnSync(process.execPath, [join(e2e, "verify-index.mjs"), "--allow-partial"], { encoding: "utf8" });
  return { phaseDir, shot, writeIndex, run };
}

test("verify-index: a linked screenshot not on disk is counted, not fatal", () => {
  const s = verifyIndexSandbox();
  s.writeIndex([{ path: "../phase-1/shell-renders.png", sha256: sha256(s.shot) }]);
  const r = s.run();
  expect(r.stderr).toBe("");
  expect(r.status).toBe(0);
  expect(r.stdout).toContain("index verified");
  expect(r.stdout).toContain("1 linked screenshot(s) not on disk (run output)");
});

test("verify-index: a screenshot on disk is still hash-checked", () => {
  const s = verifyIndexSandbox();
  writeFileSync(join(s.phaseDir, "shell-renders.png"), s.shot);
  s.writeIndex([{ path: "../phase-1/shell-renders.png", sha256: sha256(s.shot) }]);
  const ok = s.run();
  expect(ok.status).toBe(0);
  expect(ok.stdout).not.toContain("not on disk");

  s.writeIndex([{ path: "../phase-1/shell-renders.png", sha256: sha256("another image") }]);
  const tampered = s.run();
  expect(tampered.status).toBe(1);
  expect(tampered.stderr).toContain("sha256 differs for ../phase-1/shell-renders.png");
});

test("verify-index: a missing evidence file still fails (only screenshots are run output)", () => {
  const s = verifyIndexSandbox();
  s.writeIndex([], [{ path: "../phase-1/gone.json", sha256: sha256("x") }]);
  const r = s.run();
  expect(r.status).toBe(1);
  expect(r.stderr).toContain("linked file is missing: ../phase-1/gone.json");
});

interface Guard {
  guard(): boolean;
  restore(o?: { keepMarker?: boolean }): { ok: boolean; error?: string };
  pending(): boolean;
}

test("board e2e restore: no tracked change is left, and the copied screenshot survives", async () => {
  const { artifactGuard } = (await import(pathToFileURL(join(ROOT, "scripts/board-e2e/artifacts.mjs")).href)) as {
    artifactGuard(o: { root: string }): Guard;
  };
  const repo = tempDir("artifacts-restore-");
  git(repo, "init", "-q", "-b", "main");
  // The repo's own rule for screenshots.
  copyFileSync(join(ROOT, ".gitignore"), join(repo, ".gitignore"));
  mkdirSync(join(repo, "e2e/artifacts/phase-1"), { recursive: true });
  writeFileSync(join(repo, "e2e/artifacts/phase-1/report.json"), '{"run":1}\n');
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "reports");
  expect(git(repo, "ls-files").split("\n")).toContain("e2e/artifacts/phase-1/report.json");

  const guard = artifactGuard({ root: repo });
  expect(guard.guard()).toBe(false);

  // The run: rewrites the report and saves a screenshot.
  const shot = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
  writeFileSync(join(repo, "e2e/artifacts/phase-1/report.json"), '{"run":2}\n');
  writeFileSync(join(repo, "e2e/artifacts/phase-1/shell-renders.png"), shot);
  // The screenshot is ignored, so only the report shows as changed.
  expect(git(repo, "status", "--porcelain", "--", "e2e/artifacts").trim()).toBe("M e2e/artifacts/phase-1/report.json");

  // As scripts/board-e2e.mjs does: the shots the Tests tab shows are copied into results/ first.
  const results = join(repo, ".aftermath/e2e/results");
  mkdirSync(results, { recursive: true });
  copyFileSync(join(repo, "e2e/artifacts/phase-1/shell-renders.png"), join(results, "0.png"));

  const restored = guard.restore();
  expect(restored).toEqual({ ok: true });
  expect(guard.pending()).toBe(false);
  expect(readFileSync(join(repo, "e2e/artifacts/phase-1/report.json"), "utf8")).toBe('{"run":1}\n');
  expect(git(repo, "status", "--porcelain", "--", "e2e/artifacts")).toBe("");
  expect(git(repo, "status", "--porcelain", "--untracked-files=all", "--", "e2e/artifacts")).not.toContain(".png");
  expect(existsSync(join(results, "0.png"))).toBe(true);
  expect(readFileSync(join(results, "0.png")).equals(shot)).toBe(true);
});
