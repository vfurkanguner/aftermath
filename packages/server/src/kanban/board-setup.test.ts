import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MERGE_CHECKS_KEY_PREFIX, MERGE_CHECKS_MAX, TEST_SETTING_MAX } from "@aftermath/contracts";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import {
  applyBoardSetupInvalid,
  type BoardSetupScan,
  boardSetupWarnings,
  checkLabel,
  detectBoardSetup,
  makeBoardSetupScans,
  scanBoardSetup,
  suggestedE2eCommand,
} from "./board-setup.js";
import { projectKey } from "./e2e-config.js";
import { AFFECTED_UNIT_TESTS, PACKAGING_EXTERNALS, serializeMergeChecks } from "./merge-queue.js";
import { EMPTY_PROFILE, VP_TYPECHECK } from "./project-profile.js";

let dir = "";
let n = 0;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-board-setup-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fixture checkout: `files` (relative path → content; objects as JSON). */
const repo = (files: Record<string, unknown>): string => {
  n += 1;
  const root = join(dir, `repo-${n}`);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), typeof content === "string" ? content : JSON.stringify(content));
  }
  return root;
};

const NOW = () => new Date("2026-12-18T10:00:00.000Z");
const noPin = async () => null;
const scan = (root: string, folder = "") => Effect.runPromise(scanBoardSetup(root, folder, { now: NOW, pinned: noPin }));

const PNPM_WORKSPACE = {
  "package.json": { name: "root", scripts: { typecheck: "tsc -b", test: "vitest", e2e: "playwright test" } },
  "pnpm-lock.yaml": "lockfileVersion: 9\n",
  "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
  "packages/a/package.json": { name: "@x/a", scripts: { build: "tsc", lint: "eslint ." } },
  "packages/b/package.json": { scripts: { test: "vitest" } },
  "packages/no-pkg/README.md": "not a package",
  ".github/workflows/ci.yml": "on: push\n",
};

describe("scanBoardSetup", () => {
  test("a pnpm workspace: manager, lockfile, packages, scripts, e2e scripts, setup, CI", async () => {
    const s = await scan(repo(PNPM_WORKSPACE));
    expect(s.rootExists).toBe(true);
    expect(s.hasPackageJson).toBe(true);
    expect(s.lockfile).toBe("pnpm-lock.yaml");
    expect(s.detected.packageManager).toBe("pnpm");
    expect(s.detected.workspaces).toBe(true);
    expect(s.packages).toEqual([
      { name: "@x/a", path: "packages/a" },
      { name: null, path: "packages/b" },
    ]);
    expect(s.detected.scripts).toEqual(["e2e", "test", "typecheck"]);
    expect(s.detected.workspaceScripts).toEqual(["build", "lint", "test"]);
    expect(s.e2eScripts).toEqual([{ folder: "", script: "e2e", command: expect.stringContaining("e2e") }]);
    expect(s.configFile).toBeNull();
    expect(s.suggestedWorktreeSetup).toBe("pnpm -r --if-present build");
    expect(s.hasCi).toBe(true);
    expect(s.scannedAt).toBe("2026-12-18T10:00:00.000Z");
  });

  test("a folder that is gone: an empty scan", async () => {
    const s = await scan(join(dir, "nowhere"));
    expect(s.rootExists).toBe(false);
    expect(s.detected).toEqual(EMPTY_PROFILE);
    expect(boardSetupWarnings(s, { defaultChecks: [], e2eCommand: "" }).map((w) => w.code)).toEqual(["project-missing"]);
  });
});

describe("boardSetupWarnings", () => {
  test("a bare checkout names every gap", async () => {
    const s = await scan(repo({ "README.md": "hi" }));
    expect(boardSetupWarnings(s, { defaultChecks: [], e2eCommand: "" }).map((w) => w.code)).toEqual([
      "no-package-json",
      "no-default-checks",
      "no-e2e",
      "no-ci",
    ]);
  });

  test("no lockfile, an unavailable pin; a stored E2E command is an e2e", async () => {
    const s: BoardSetupScan = {
      ...(await scan(repo({ "package.json": { scripts: { test: "vitest" } } }))),
      pinned: { name: "pnpm", version: "10.1.0", source: "packageManager", runner: "unavailable" },
    };
    const codes = boardSetupWarnings(s, { defaultChecks: ["npm run test"], e2eCommand: "make e2e" }).map((w) => w.code);
    expect(codes).toEqual(["no-lockfile", "pin-unavailable", "no-ci"]);
  });

  test("a full workspace has none", async () => {
    const s = await scan(repo(PNPM_WORKSPACE));
    expect(boardSetupWarnings(s, { defaultChecks: ["pnpm run test"], e2eCommand: "" })).toEqual([]);
  });
});

describe("suggestedE2eCommand", () => {
  test("the config's default first, else the root's e2e script, else none", async () => {
    const withConfig = await scan(repo({ "package.json": {}, "e2e.config.ts": "export default {}" }));
    expect(withConfig.configFile).toBe("e2e.config.ts");
    expect(suggestedE2eCommand(withConfig)).toBe(withConfig.defaultCommand);
    const withScript = await scan(repo({ "package.json": { scripts: { "test:e2e": "playwright test" } }, "yarn.lock": "" }));
    expect(suggestedE2eCommand(withScript)).toBe("yarn run test:e2e");
    expect(suggestedE2eCommand(await scan(repo({ "package.json": {} })))).toBeNull();
  });
});

describe("checkLabel", () => {
  test("tokens by name, commands by task", () => {
    expect(checkLabel(AFFECTED_UNIT_TESTS)).toBe("Unit tests (affected packages)");
    expect(checkLabel(PACKAGING_EXTERNALS)).toBe("Packaging externals");
    expect(checkLabel(VP_TYPECHECK)).toBe("Typecheck");
    expect(checkLabel("pnpm run typecheck")).toBe("Typecheck");
    expect(checkLabel("pnpm -r --if-present run test")).toBe("Unit tests");
    expect(checkLabel("pnpm exec turbo run lint")).toBe("Lint");
    expect(checkLabel("npm run test:e2e")).toBe("E2E tests");
    expect(checkLabel("yarn build")).toBe("Build");
    expect(checkLabel("make verify")).toBe("make verify");
  });
});

describe("applyBoardSetupInvalid", () => {
  test("too many checks, or a setting too long; else none", () => {
    expect(applyBoardSetupInvalid({ mergeChecks: Array.from({ length: MERGE_CHECKS_MAX + 1 }, (_, i) => `c${i}`) })).toBe("merge-checks");
    expect(applyBoardSetupInvalid({ e2eCommand: "x".repeat(TEST_SETTING_MAX + 1) })).toBe("test-settings");
    expect(applyBoardSetupInvalid({ worktreeSetup: "x".repeat(TEST_SETTING_MAX + 1) })).toBe("test-settings");
    expect(applyBoardSetupInvalid({ mergeChecks: ["pnpm run test"], e2eCommand: "e2e run", worktreeSetup: "" })).toBeNull();
  });
});

describe("detectBoardSetup", () => {
  test("composes the scan with the stored settings; the scan is kept until a rescan", async () => {
    const root = repo(PNPM_WORKSPACE);
    const dbDir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-board-setup-db-")));
    let scans = 0;
    const store = makeBoardSetupScans((r, folder) => {
      scans += 1;
      return scanBoardSetup(r, folder, { now: NOW, pinned: async () => ({ name: "pnpm", version: "10.1.0", source: "packageManager", runner: "corepack" }) });
    });
    try {
      const [first, second, third] = await Effect.runPromise(
        Effect.gen(function* () {
          const project = yield* Projects.insertOrGet({ name: "p", path: root });
          const first = yield* detectBoardSetup(store, project.id, false);
          yield* Settings.set(projectKey(MERGE_CHECKS_KEY_PREFIX, project.id), serializeMergeChecks(["make verify"]));
          const second = yield* detectBoardSetup(store, project.id, false);
          const third = yield* detectBoardSetup(store, project.id, true);
          return [first, second, third] as const;
        }).pipe(Effect.provide(dbLayer(dbDir)), Effect.scoped, Effect.orDie),
      );
      expect(first.packageManager).toEqual({
        name: "pnpm",
        lockfile: "pnpm-lock.yaml",
        pinned: { name: "pnpm", version: "10.1.0", source: "packageManager", runner: "corepack" },
        corepack: true,
      });
      expect(first.workspaces.packages.map((p) => p.path)).toEqual(["packages/a", "packages/b"]);
      expect(first.mergeChecks.defaults).toEqual([
        { label: "Typecheck", command: "pnpm run typecheck" },
        { label: "Unit tests", command: "pnpm run test" },
      ]);
      expect(first.mergeChecks.current).toEqual(first.mergeChecks.defaults);
      expect(first.mergeChecks.autoMerge).toBe(true);
      expect(first.e2e.command).toBe("");
      expect(first.worktreeSetup).toEqual({ suggested: "pnpm -r --if-present build", current: "" });
      expect(first.warnings).toEqual([]);
      // Settings are read every time; the scan is not redone.
      expect(second.mergeChecks.current).toEqual([{ label: "make verify", command: "make verify" }]);
      expect(scans).toBe(2);
      expect(third.scannedAt).toBe(first.scannedAt);
    } finally {
      rmSync(dbDir, { recursive: true, force: true });
    }
  });
});
