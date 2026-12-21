import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_REQUIRE_E2E_KEY_PREFIX,
  NO_E2E_TEST_SKIPPED_LINE,
  SET_UP_E2E_COPY,
  touchesOwnerOnlyTestSettings,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { configAtCommit, discoverE2eScripts, e2ePresence, isE2eScriptName, projectKey, testSkipOf } from "./e2e-config.js";
import { reviewApproveStep, skipTestWrite } from "./engine.js";

/*
 * AFT-563: a project with no e2e (no e2e.config, no E2E command) used to send every normal-risk
 * card to Test after review, where it stopped with "Set up e2e for this project". Now a normal
 * card skips Test like a light one (Review → Merge, "No e2e set up: Test skipped"); a strict card
 * still goes to Test and asks, and so does every card once the owner requires e2e. Discovery also
 * finds package.json e2e scripts (root and workspaces), offered as the project's e2e.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const writeJson = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

test("e2e script names: e2e, e2e:*, test:e2e, test:e2e:*", () => {
  for (const name of ["e2e", "e2e:web", "e2e:all", "test:e2e", "test:e2e:ci"]) expect(isE2eScriptName(name)).toBe(true);
  for (const name of ["test", "e2etest", "lint:e2e", "pree2e", "test:unit", "e2e:"]) expect(isE2eScriptName(name)).toBe(false);
});

test("discovers e2e:* scripts in the root package.json and pnpm workspaces, run by the root's package manager", async () => {
  const root = tempDir("e2e-scripts-pnpm-");
  writeJson(join(root, "package.json"), {
    name: "root",
    scripts: { build: "tsc", e2e: "playwright test", "e2e:web": "playwright test -c web", "test:e2e": "x", lint: "eslint" },
  });
  writeFileSync(join(root, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n  - \"packages/**\"\n  - '!apps/ignored'\n# comment\nonlyBuiltDependencies:\n  - esbuild\n");
  writeJson(join(root, "apps", "web", "package.json"), { name: "web", scripts: { "e2e:ui": "playwright test", test: "vitest" } });
  writeJson(join(root, "apps", "ignored", "package.json"), { name: "ignored", scripts: { e2e: "x" } });
  writeJson(join(root, "apps", "api", "package.json"), { name: "api", scripts: { test: "vitest" } });
  writeJson(join(root, "packages", "deep", "kit", "package.json"), { name: "kit", scripts: { "test:e2e:ci": "x", "e2e:empty": "" } });
  writeJson(join(root, "packages", "node_modules", "dep", "package.json"), { name: "dep", scripts: { e2e: "x" } });

  expect(await discoverE2eScripts(root)).toEqual([
    { folder: "", script: "e2e", command: "pnpm run e2e" },
    { folder: "", script: "e2e:web", command: "pnpm run e2e:web" },
    { folder: "", script: "test:e2e", command: "pnpm run test:e2e" },
    { folder: "apps/web", script: "e2e:ui", command: "pnpm run e2e:ui" },
    { folder: "packages/deep/kit", script: "test:e2e:ci", command: "pnpm run test:e2e:ci" },
  ]);
});

test("discovers scripts in package.json workspaces; npm passes --output through with --", async () => {
  const root = tempDir("e2e-scripts-npm-");
  writeJson(join(root, "package.json"), { name: "root", workspaces: ["site"] });
  writeJson(join(root, "site", "package.json"), { name: "site", scripts: { "e2e:smoke": "cypress run" } });
  expect(await discoverE2eScripts(root)).toEqual([{ folder: "site", script: "e2e:smoke", command: "npm run e2e:smoke --" }]);

  const yarn = tempDir("e2e-scripts-yarn-");
  writeJson(join(yarn, "package.json"), { name: "root", workspaces: { packages: ["pkgs/*"] }, scripts: { e2e: "x" } });
  writeFileSync(join(yarn, "yarn.lock"), "");
  writeJson(join(yarn, "pkgs", "a", "package.json"), { scripts: { "e2e:a": "x" } });
  expect((await discoverE2eScripts(yarn)).map((s) => [s.folder, s.command])).toEqual([
    ["", "yarn run e2e"],
    ["pkgs/a", "yarn run e2e:a"],
  ]);
  // No package.json at all: nothing found, nothing thrown.
  expect(await discoverE2eScripts(tempDir("e2e-scripts-none-"))).toEqual([]);
});

test("which approves skip Test: light always, normal only with no e2e and not required, strict never", () => {
  expect(testSkipOf({ level: "light", hasE2e: true, requireE2e: true })).toBe("light");
  expect(testSkipOf({ level: "normal", hasE2e: false, requireE2e: false })).toBe("no-e2e");
  expect(testSkipOf({ level: "normal", hasE2e: true, requireE2e: false })).toBeNull();
  expect(testSkipOf({ level: "normal", hasE2e: false, requireE2e: true })).toBeNull();
  expect(testSkipOf({ level: "strict", hasE2e: false, requireE2e: false })).toBeNull();
});

const card = (id: string, projectId: string) =>
  Cards.insert({
    id,
    projectId,
    column: "review",
    rank: "a0",
    title: id,
    description: "",
    agent: "claude",
    model: "m",
    permissionMode: "auto",
    accountId: "claude-default",
  });

test("a no-e2e project's normal card goes Review → Merge with the note; a strict card still asks; e2e required asks", async () => {
  const root = tempDir("no-e2e-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  // A worktree with a package.json but no e2e.config and no E2E command: no e2e set up.
  const worktree = join(root, "wt");
  writeJson(join(worktree, "package.json"), { name: "p", scripts: { test: "vitest" } });
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      const presence = yield* e2ePresence(project.id, worktree);
      expect(presence).toEqual({ hasE2e: false, requireE2e: false, unitTestsStandIn: false });

      // Normal card: skips Test, lands in Merge, says why.
      yield* card("normal", project.id);
      const normal = Option.getOrThrow(yield* Cards.get("normal"));
      const skip = testSkipOf({ level: "normal", ...presence });
      expect(skip).toBe("no-e2e");
      const into = yield* skipTestWrite(normal, NO_E2E_TEST_SKIPPED_LINE, true);
      expect(into).toBe("merge");
      expect(Option.getOrThrow(yield* Cards.get("normal")).column).toBe("merge");
      expect((yield* CardActivity.list("normal", 20)).map((l) => l.text)).toContain(NO_E2E_TEST_SKIPPED_LINE);

      // Strict card: no skip, so it goes to Test, which stops with the set-up copy.
      expect(testSkipOf({ level: "strict", ...presence })).toBeNull();
      expect(SET_UP_E2E_COPY).toBe("Set up e2e for this project");

      // The owner requires e2e: normal cards go to Test (and ask) again.
      yield* Settings.set(projectKey(BOARD_REQUIRE_E2E_KEY_PREFIX, project.id), "1");
      const required = yield* e2ePresence(project.id, worktree);
      expect(required).toEqual({ hasE2e: false, requireE2e: true, unitTestsStandIn: false });
      expect(testSkipOf({ level: "normal", ...required })).toBeNull();
      yield* Settings.set(projectKey(BOARD_REQUIRE_E2E_KEY_PREFIX, project.id), "");

      // An E2E command, or a config file the card's worktree has, is an e2e set up: Test runs.
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), "pnpm run e2e");
      expect((yield* e2ePresence(project.id, worktree)).hasE2e).toBe(true);
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), "");
      writeFileSync(join(worktree, "e2e.config.ts"), "export default {};\n");
      expect((yield* e2ePresence(project.id, worktree)).hasE2e).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

test("a card that deletes its project's e2e config at the base does not skip Test (read at the base too)", async () => {
  const root = tempDir("no-e2e-base-");
  const proj = join(root, "proj");
  const wt = join(root, "wt");
  mkdirSync(wt);
  git(wt, "init", "-q", "-b", "main");
  writeFileSync(join(wt, "e2e.config.ts"), "export default {};\n");
  writeFileSync(join(wt, "app.ts"), "export const a = 1;\n");
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "base with e2e config");
  const baseSha = git(wt, "rev-parse", "HEAD");
  // The card's change deletes the config (committed, as lightCommit would).
  unlinkSync(join(wt, "e2e.config.ts"));
  git(wt, "commit", "-qam", "card: drop e2e config");
  mkdirSync(proj);

  expect(await configAtCommit(wt, baseSha, "")).toBe(true);
  expect(await configAtCommit(wt, "HEAD", "")).toBe(false);
  // An unreadable base: git cannot tell (the caller fails closed).
  expect(await configAtCommit(wt, "0".repeat(40), "")).toBeNull();

  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      // The worktree alone has no config any more…
      expect((yield* e2ePresence(project.id, wt)).hasE2e).toBe(false);
      // …but its base had one: the project has e2e, the normal card goes to Test.
      const presence = yield* e2ePresence(project.id, wt, baseSha);
      expect(presence).toEqual({ hasE2e: true, requireE2e: false, unitTestsStandIn: false });
      expect(testSkipOf({ level: "normal", ...presence })).toBeNull();
      // A base git cannot read counts as set up (fail closed).
      expect((yield* e2ePresence(project.id, wt, "0".repeat(40))).hasE2e).toBe(true);
      // A base with no config and a worktree with none: no e2e, the card skips Test.
      const bare = git(wt, "rev-parse", "HEAD");
      expect(testSkipOf({ level: "normal", ...(yield* e2ePresence(project.id, wt, bare)) })).toBe("no-e2e");
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});

test("Require e2e and the once-per-project question are the owner's: a paired non-owner is refused", () => {
  expect(touchesOwnerOnlyTestSettings({ requireE2e: false })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ e2eScriptAsked: true })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ timeoutMin: 20 })).toBe(false);
});

test("AFT-568: reviewApproveStep chooses noE2e skip, lightDone, or approve (Test) accurately", () => {
  const noE2e = { level: "normal" as const, line: NO_E2E_TEST_SKIPPED_LINE };
  // Normal card with lightDone + noE2e matching its level skips Test with the no-e2e line.
  expect(reviewApproveStep({ lightDone: true, proofFromTest: false, light: false, noE2e, levelNow: "normal" })).toEqual({
    kind: "light-done",
    line: NO_E2E_TEST_SKIPPED_LINE,
  });
  // Card whose risk was raised to strict since noE2e was read goes to Test (approveStep).
  expect(reviewApproveStep({ lightDone: true, proofFromTest: false, light: false, noE2e, levelNow: "strict" })).toEqual({
    kind: "test",
  });
  // Light card with lightDone and no noE2e gets lightDoneStep (no custom line).
  expect(reviewApproveStep({ lightDone: true, proofFromTest: false, light: true, noE2e: null, levelNow: "light" })).toEqual({
    kind: "light-done",
  });
  // Without lightDone or when a red-main bug still needs proof from Test: goes to Test.
  expect(reviewApproveStep({ lightDone: false, proofFromTest: false, light: false, noE2e, levelNow: "normal" })).toEqual({
    kind: "test",
  });
  expect(reviewApproveStep({ lightDone: true, proofFromTest: true, light: true, noE2e: null, levelNow: "light" })).toEqual({
    kind: "test",
  });
});
