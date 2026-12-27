import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import {
  WorkflowWakeBus,
  compareStepAgainstHistory,
  formatTimingComparison,
  formatWakeNoticeLine,
  recordAndCompareStep,
} from "./ci-telemetry.js";
import {
  assertHiddenDirOutsideRepo,
  extractSignatureOnlyView,
  sanitizeHiddenCheckOutput,
} from "./holdout-tests.js";
import {
  formatMutationAdvisory,
  generateDiffMutants,
  runMicroMutationAdvisory,
} from "./micro-mutation.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("micro-mutation (Phase 5 — Zero-LLM Language-Agnostic Diff Mutator)", () => {
  it("generates surgical control-flow/boundary mutants across TS, Go, and Python while skipping tests & logs", () => {
    const diff = [
      "+++ b/src/calc.ts",
      "@@ -10,2 +10,5 @@",
      "+  if (count >= limit && active === true) {",
      "+    console.log(count === limit);",
      "+    return true;",
      "+  }",
      "+++ b/src/calc.test.ts",
      "@@ -1,0 +1,2 @@",
      "+  expect(1 === 1).toBe(true);",
      "+++ b/pkg/auth.py",
      "@@ -5,0 +5,2 @@",
      "+  if is_admin and verified:",
      "+      return True",
    ].join("\n");

    const mutants = generateDiffMutants(diff, 10);
    // Skips console.log and src/calc.test.ts!
    expect(mutants.some((m) => m.file === "src/calc.test.ts")).toBe(false);
    expect(mutants.some((m) => m.original.includes("console.log"))).toBe(false);
    expect(mutants.some((m) => m.file === "src/calc.ts" && m.line === 10)).toBe(true);
    expect(mutants.some((m) => m.file === "pkg/auth.py" && m.mutated.includes(" or "))).toBe(true);

    // M7: must NOT mutate English "and"/"or" inside TS strings, must NOT drift on `\ No newline`, must reset on `+++ /dev/null`
    const m7Diff = [
      "+++ b/src/msg.ts",
      "@@ -1,1 +1,3 @@",
      " const a = 1;",
      "\\ No newline at end of file",
      '+const msg = "read and write or fail";',
      "+if (x >= 2) return true;",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-const old = true;",
    ].join("\n");
    const m7 = generateDiffMutants(m7Diff, 10);
    expect(m7).toHaveLength(1);
    expect(m7[0]?.file).toBe("src/msg.ts");
    expect(m7[0]?.line).toBe(3);
  });

  it("skips slow suites (>5s baseline) and formats surviving mutants as a concise reviewer advisory", async () => {
    const skipped = await Effect.runPromise(
      runMicroMutationAdvisory({
        unifiedDiff: "+++ b/src/a.ts\n@@ -1,0 +1,1 @@\n+if (a >= b) return true;\n",
        baselineUnitDurationMs: 12_000,
        testMutantKilled: () => Effect.succeed(true),
      }),
    );
    expect(skipped.ran).toBe(false);
    expect(skipped.skipReason).toContain("5000 ms");

    const ran = await Effect.runPromise(
      runMicroMutationAdvisory({
        unifiedDiff: "+++ b/src/a.ts\n@@ -1,0 +1,2 @@\n+if (a >= b) return true;\n+if (c === d) return false;\n",
        baselineUnitDurationMs: 400,
        testMutantKilled: (m) => Effect.succeed(m.line === 1),
      }),
    );
    expect(ran.ran).toBe(true);
    expect(ran.total).toBe(2);
    expect(ran.killed).toBe(1);
    expect(ran.survived).toHaveLength(1);
    const advisory = formatMutationAdvisory(ran);
    expect(advisory).toContain("1/2 diff mutants killed (50%)");
    expect(advisory).toContain("src/a.ts:2");
  });
});

describe("holdout-tests (Phase 5 — Signature-Only View & Hidden Checks Vault)", () => {
  it("strips function bodies across languages while preserving public signatures for compiling holdout tests", () => {
    const tsSource = [
      "export interface Score {",
      "  readonly value: number;",
      "}",
      "export const quickCheck = (x: number) => x > 10 ? 'secret' : 'nope';",
      "export function computeScore(a: number, b: number): number {",
      "  const secretBug = a + b + 999;",
      "  return secretBug;",
      "}",
    ].join("\n");
    const view = extractSignatureOnlyView("src/score.ts", tsSource);
    expect(view).toContain("readonly value: number;");
    expect(view).toContain("export const quickCheck = (x: number) => /* body omitted */");
    expect(view).not.toContain("secret");
    expect(view).toContain("export function computeScore(a: number, b: number): number");
    expect(view).not.toContain("secretBug");
  });

  it("enforces hidden checks directory lies strictly outside repo & worktree (and inside dataDir) and scrubs paths & code frames (B6)", () => {
    const unsafe = assertHiddenDirOutsideRepo({
      hiddenDir: "/repo/.hidden",
      repoRoot: "/repo",
      cardWorktree: "/wt/card-1",
    });
    expect(unsafe.safe).toBe(false);

    const outsideDataDir = assertHiddenDirOutsideRepo({
      hiddenDir: "/tmp/hidden-checks/proj-1",
      repoRoot: "/repo",
      cardWorktree: "/wt/card-1",
      dataDir: "/var/aftermath",
    });
    expect(outsideDataDir.safe).toBe(false);

    const safe = assertHiddenDirOutsideRepo({
      hiddenDir: "/var/aftermath/hidden-checks/proj-1",
      repoRoot: "/repo",
      cardWorktree: "/wt/card-1",
      dataDir: "/var/aftermath",
    });
    expect(safe.safe).toBe(true);

    const scrubbed = sanitizeHiddenCheckOutput(
      "FAIL at /var/aftermath/hidden-checks/proj-1/check-license.mjs:12: missing MIT header\n  12 | expect(secret).toBe(true)\n",
      "/var/aftermath/hidden-checks/proj-1",
    );
    expect(scrubbed).not.toContain("/var/aftermath/hidden-checks/proj-1");
    expect(scrubbed).not.toContain("expect(secret)");
    expect(scrubbed).toContain("<hidden-check>/check-license.mjs:12");
  });
});

describe("ci-telemetry & wake notices (Phase 5 — Step/CPU Median & Live Wake Bus)", () => {
  it("separates real code regressions from host throttling against rolling 10-run median", () => {
    const history = Array.from({ length: 5 }, () => ({ wallMs: 10_000, cpuUserMs: 4_000, cpuSysMs: 1_000 }));

    // Wall +50% AND CPU +60% → real code regression!
    const regression = compareStepAgainstHistory(
      { stepName: "unit", wallMs: 15_000, cpuUserMs: 6_500, cpuSysMs: 1_500, hostLoad: 1.5 },
      history,
    );
    expect(regression.diagnosis).toBe("code-regression");
    expect(formatTimingComparison(regression)).toContain("[code-regression]");

    // Wall +50% BUT CPU flat (+2%) → host throttled!
    const throttled = compareStepAgainstHistory(
      { stepName: "unit", wallMs: 15_000, cpuUserMs: 4_100, cpuSysMs: 1_000, hostLoad: 12.0 },
      history,
    );
    expect(throttled.diagnosis).toBe("host-throttled");
    expect(formatTimingComparison(throttled)).toContain("[host-throttled]");
  });

  it("persists step telemetry in SQLite and emits live wake notices without polling", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "aftermath-telemetry-"));
    dirs.push(dataDir);

    await Effect.runPromise(
      Effect.gen(function* () {
        const project = yield* Projects.insertOrGet({ name: "tel-proj", path: join(dataDir, "repo") });
        for (let i = 0; i < 4; i++) {
          yield* recordAndCompareStep({
            projectId: project.id,
            cardId: null,
            runKind: "verify",
            stepName: "go:test",
            wallMs: 2_000,
            cpuUserMs: 1_000,
            cpuSysMs: 200,
            status: "passed",
          });
        }
        const latest = yield* recordAndCompareStep({
          projectId: project.id,
          cardId: null,
          runKind: "verify",
          stepName: "go:test",
          wallMs: 4_000,
          cpuUserMs: 2_200,
          cpuSysMs: 300,
          status: "passed",
        });
        expect(latest.comparison.diagnosis).toBe("code-regression");
        expect(latest.comparison.wallDeltaPct).toBe(100);
      }).pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped),
    );

    const bus = new WorkflowWakeBus();
    const received: string[] = [];
    const unsub = bus.subscribe((n) => received.push(formatWakeNoticeLine(n)));
    bus.emit({
      kind: "card-merge-held",
      projectId: "p1",
      cardId: "c-9",
      title: "AFT-900",
      summary: "Main is red at abc123",
    });
    unsub();
    expect(received).toEqual(["[card-merge-held] AFT-900: Main is red at abc123"]);
    expect(bus.recentForProject("p1")).toHaveLength(1);
  });
});
