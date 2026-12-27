import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { WORKFLOW_CONFIG_FILE } from "@aftermath/contracts";
import { isRuleFile } from "../sandbox/policy.js";
import {
  buildLocalReproCommand,
  detectToolchain,
  isWorkflowConfigError,
  loadWorkflowConfig,
  matchesAnyGlob,
  parseWorkflowConfig,
  resolveWorkflowChecks,
  type CapabilityProbe,
} from "./toolchain-profile.js";

const tempDirs: string[] = [];
const mkTemp = async () => {
  const dir = await mkdtemp(join(tmpdir(), "aftermath-toolchain-test-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const okProbe = (platform: NodeJS.Platform = "linux"): CapabilityProbe => ({
  platform,
  fileExists: async () => true,
  tcpListening: async () => true,
  hasCommand: async () => true,
});

describe("toolchain-profile (Phase 1)", () => {
  it("marks aftermath.workflow.json as a C0 rule file", () => {
    expect(isRuleFile(WORKFLOW_CONFIG_FILE)).toBe(true);
    expect(isRuleFile("AFTERMATH.WORKFLOW.JSON")).toBe(true);
    expect(isRuleFile("nested/aftermath.workflow.json")).toBe(true);
  });

  it("parses valid aftermath.workflow.json and rejects escaping paths or duplicate ids", () => {
    const ok = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        preserveOnReset: ["target", ".venv"],
        checks: [
          {
            id: "go:test",
            tier: "fast",
            scope: "affected-unit",
            command: "go test ./...",
            affectedCommand: "go test {dirs}",
            inputs: ["**/*.go", "go.mod"],
            requires: ["cmd:go", "env:config/.env", "tcp:127.0.0.1:5432"],
            os: ["linux", "darwin"],
          },
        ],
        merge: { maxBatchSize: 6, allowStackedDeps: true },
        review: { stewardMaxLines: 25, crossModel: true },
      }),
    );
    expect(isWorkflowConfigError(ok)).toBe(false);
    if (!isWorkflowConfigError(ok)) {
      expect(ok.preserveOnReset).toEqual(["target", ".venv"]);
      expect(ok.checks).toHaveLength(1);
      expect(ok.merge.maxBatchSize).toBe(6);
      expect(ok.merge.optimisticPostMerge).toBe(false);
      expect(ok.review.stewardMaxLines).toBe(25);
    }

    const escapeEnv = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        checks: [{ id: "bad", tier: "fast", scope: "repo", command: "test", requires: ["env:../secret"] }],
      }),
    );
    expect(isWorkflowConfigError(escapeEnv)).toBe(true);

    const dupId = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        checks: [
          { id: "dup", tier: "fast", scope: "repo", command: "a" },
          { id: "dup", tier: "fast", scope: "repo", command: "b" },
        ],
      }),
    );
    expect(isWorkflowConfigError(dupId)).toBe(true);
  });

  it("auto-detects polyglot repositories (Go + Python + Rust + Swift + JVM)", async () => {
    const dir = await mkTemp();
    await writeFile(join(dir, "go.mod"), "module example.com/app\n");
    await writeFile(join(dir, "pyproject.toml"), "[tool.uv]\n[tool.ruff]\n");
    await writeFile(join(dir, "uv.lock"), "");
    await writeFile(join(dir, "Cargo.toml"), "[workspace]\nmembers = [\"crates/core\"]\n");
    await writeFile(join(dir, "Package.swift"), "// swift-tools-version: 5.9\n");

    const detected = await Effect.runPromise(detectToolchain(dir));
    expect(detected.ecosystems).toEqual(expect.arrayContaining(["go", "python", "rust", "swift"]));
    expect(detected.checks.some((c) => c.id === "go:test" && c.command === "go test ./..." && c.affectedCommand === undefined)).toBe(true);
    expect(detected.checks.some((c) => c.id === "python:pytest" && c.command === "uv run pytest" && c.affectedCommand === undefined)).toBe(true);
    expect(detected.checks.some((c) => c.id === "rust:test" && c.scope === "affected-unit")).toBe(true);
    expect(detected.checks.some((c) => c.id === "swift:test")).toBe(true);
  });

  it("falls back to Makefile / justfile generic repos cleanly", async () => {
    const dir = await mkTemp();
    await writeFile(join(dir, "Makefile"), "test:\n\techo ok\n");
    const cfg = await Effect.runPromise(loadWorkflowConfig(dir));
    expect(isWorkflowConfigError(cfg)).toBe(false);
    if (!isWorkflowConfigError(cfg)) {
      expect(cfg.checks.map((c) => c.id)).toEqual(["generic:make-test"]);
    }
  });

  it("substitutes affected targets and skips OS/env mismatches cleanly instead of failing", async () => {
    const parsed = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        checks: [
          {
            id: "go:test",
            tier: "fast",
            scope: "affected-unit",
            command: "go test ./...",
            affectedCommand: "go test {dirs}",
            inputs: ["**/*.go"],
            requires: ["cmd:go"],
          },
          {
            id: "ios:sim",
            tier: "heavy",
            scope: "repo",
            command: "xcodebuild test",
            os: ["darwin"],
            runOn: ["strict"],
          },
          {
            id: "api:int",
            tier: "integration",
            scope: "repo",
            command: "pytest tests/integration",
            requires: ["env:apps/api/.env", "tcp:127.0.0.1:5432"],
          },
        ],
      }),
    );
    expect(isWorkflowConfigError(parsed)).toBe(false);
    if (isWorkflowConfigError(parsed)) return;

    const probe: CapabilityProbe = {
      platform: "linux",
      fileExists: async (rel) => rel !== "apps/api/.env",
      tcpListening: async () => true,
      hasCommand: async () => true,
    };

    const resolved = await resolveWorkflowChecks({
      config: parsed,
      changedFiles: ["pkg/auth/token.go", "pkg/auth/token_test.go"],
      risk: "strict",
      stage: "verify",
      probe,
    });

    const goCheck = resolved.find((r) => r.def.id === "go:test");
    expect(goCheck?.skipReason).toBeNull();
    expect(goCheck?.command).toBe("go test ./pkg/auth");

    const iosCheck = resolved.find((r) => r.def.id === "ios:sim");
    expect(iosCheck?.skipReason).toContain("requires OS darwin");

    const apiCheck = resolved.find((r) => r.def.id === "api:int");
    expect(apiCheck?.skipReason).toContain("missing env file apps/api/.env");
  });

  it("matches globs accurately and builds exact local repro commands", async () => {
    expect(matchesAnyGlob("packages/server/src/a.ts", ["**/*.ts"])).toBe(true);
    expect(matchesAnyGlob("README.md", ["**/*.ts"])).toBe(false);
    expect(matchesAnyGlob("apps/web/src/a.tsx", ["apps/web/**/*.{ts,tsx}"])).toBe(true);

    const dir = await mkTemp();
    await mkdir(join(dir, "apps/api"), { recursive: true });
    const repro = buildLocalReproCommand({
      worktree: dir,
      check: { command: "go test ./pkg/auth", dir: "apps/api" },
      runId: "run-42",
    });
    expect(repro).toContain("AFTERMATH_RUN_ID=run-42");
    expect(repro).toContain("go test ./pkg/auth");
    expect(repro).toContain(join(dir, "apps/api"));
  });

  it("prevents chained placeholder shell injection (B1), compiles brace wildcards (M3), fails closed on mistyped config (m1), and quotes cleanly on Windows (M4)", async () => {
    // M3: wildcards inside braces must compile cleanly without throwing
    expect(matchesAnyGlob("src/app.tsx", ["src/{*.ts,*.tsx}"])).toBe(true);
    expect(matchesAnyGlob("src/app.css", ["src/{*.ts,*.tsx}"])).toBe(false);

    // m1: mistyped merge/review field must fail closed instead of silently enabling defaults
    const badSteward = parseWorkflowConfig(
      JSON.stringify({ version: 1, checks: [], review: { stewardMaxLines: "0" } }),
    );
    expect(isWorkflowConfigError(badSteward)).toBe(true);

    // B1: malicious filename `a/{files}/x.go` + `b/';id;#.go` must NOT re-expand `{files}` inside quotes!
    const parsed = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        checks: [
          {
            id: "go:test",
            tier: "fast",
            scope: "affected-unit",
            command: "go test ./...",
            affectedCommand: "go test {dirs}",
            inputs: ["**/*.go"],
          },
          {
            id: "heavy:always",
            tier: "heavy",
            scope: "repo",
            command: "echo heavy",
            runOn: ["always"],
          },
        ],
      }),
    );
    expect(isWorkflowConfigError(parsed)).toBe(false);
    if (isWorkflowConfigError(parsed)) return;

    const resolved = await resolveWorkflowChecks({
      config: parsed,
      changedFiles: ["a/{files}/x.go", "b/';id;#.go"],
      risk: "normal",
      stage: "hand-in",
      probe: okProbe("linux"),
    });
    // m1: heavy check must NOT run at hand-in even with runOn: ["always"]
    expect(resolved.some((r) => r.def.id === "heavy:always")).toBe(false);
    const goCmd = resolved.find((r) => r.def.id === "go:test")!.command;
    // Literal `{files}` stays safely single-quoted and is NEVER expanded to `;id;#`!
    expect(goCmd).toContain("'./a/{files}'");
    expect(goCmd).not.toContain(";id;#");

    // M4: Windows repro uses `cd /d` and refuses cmd.exe metacharacter injection in affectedCommand
    const winRepro = buildLocalReproCommand({
      worktree: "C:\\work\\my app",
      check: { command: "pytest", dir: "" },
      runId: "r-1",
      platform: "win32",
    });
    expect(winRepro).toContain('cd /d "C:\\work\\my app"');
    expect(winRepro).toContain("set AFTERMATH_RUN_ID=r-1");

    const winUnsafe = await resolveWorkflowChecks({
      config: parsed,
      changedFiles: ['pkg/a"&whoami&"/x.go'],
      risk: "normal",
      stage: "hand-in",
      probe: okProbe("win32"),
    });
    // Unsafe Windows metacharacters MUST fall back cleanly to static `def.command` (`go test ./...`)!
    expect(winUnsafe.find((r) => r.def.id === "go:test")?.command).toBe("go test ./...");

    // Manifest changes (`go.mod`) MUST fall back to full `go test ./...` rather than `go test .`!
    const goModParsed = parseWorkflowConfig(
      JSON.stringify({
        version: 1,
        checks: [
          {
            id: "go:test",
            tier: "fast",
            scope: "affected-unit",
            command: "go test ./...",
            affectedCommand: "go test {dirs}",
            inputs: ["**/*.go", "go.mod", "go.sum"],
          },
        ],
      }),
    );
    expect(isWorkflowConfigError(goModParsed)).toBe(false);
    if (!isWorkflowConfigError(goModParsed)) {
      const goModResolved = await resolveWorkflowChecks({
        config: goModParsed,
        changedFiles: ["go.mod"],
        risk: "normal",
        stage: "verify",
        probe: okProbe("linux"),
      });
      expect(goModResolved[0]?.command).toBe("go test ./...");
    }
  });
});
