import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AFTERMATH_RUN_ID_ENV,
  BOARD_E2E_COMMAND_KEY_PREFIX,
  BOARD_E2E_FOLDER_KEY_PREFIX,
  BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX,
  BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX,
  NO_E2E_TEST_SKIPPED_LINE,
  PER_RUN_RESOURCES_GUIDANCE,
  setUpE2eCardBrief,
  touchesOwnerOnlyTestSettings,
  UNIT_TESTS_STAND_IN_LINE,
} from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardActivity from "../db/card-activity.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { SuiteRuns } from "../test-support/fake-suite.js";
import {
  defaultSuiteCommand,
  discoverE2eScripts,
  e2ePresence,
  e2eScriptsAtCommit,
  projectKey,
  readTestSettings,
  resolveSuite,
  suiteScriptOf,
  type TestSettingValues,
  testSkipOf,
} from "./e2e-config.js";
import { skipTestWrite } from "./engine.js";
import { STRICT_OWNER_HOLD_NO_E2E_LINE } from "./risk-policy.js";
import { runCheck } from "./merge-checks.js";
import { setupPrompt } from "./prompt.js";
import { newRunId, runSuite } from "./test-run.js";

/*
 * AFT-599: e2e without a dead end. A project whose package.json has an e2e script runs it in Test
 * when no E2E command and no config file are set (and the board shows it as the command used); a
 * strict card in a project with no e2e gets a way forward (unit tests may stand in, or a "Set up
 * e2e" card); every suite and check run gets its own `AFTERMATH_RUN_ID`.
 */

const dirs: string[] = [];
const runs = new SuiteRuns();
afterEach(async () => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  expect(await runs.cleanup()).toEqual([]);
}, 30_000);
const tempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};
const writeJson = (path: string, value: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

const settingsOf = (over: Partial<TestSettingValues> = {}): TestSettingValues => ({
  e2eCommand: "",
  projectFolder: "",
  appStartCommand: "",
  appUrl: "",
  timeoutMin: 20,
  quarantineReleaseAfter: 5,
  flakyRepeat: 20,
  mainBatchHours: 3,
  suiteUnsandboxed: false,
  testTurn: "auto",
  requireE2e: false,
  scriptAsked: false,
  unitTestsStandIn: false,
  worktreeSetup: "",
  worktreeFiles: "",
  services: "",
  ...over,
});

const ROOT_SCRIPT = { folder: "", script: "e2e", command: "pnpm run e2e" };
const WEB_SCRIPT = { folder: "apps/web", script: "e2e", command: "pnpm run e2e" };
const script = (folder: string, name: string) => ({ folder, script: name, command: `pnpm run ${name}` });

test("the script Test runs: the folder setting's first, else the first found; none once set or dismissed", () => {
  const scripts = [ROOT_SCRIPT, WEB_SCRIPT];
  expect(suiteScriptOf(settingsOf(), scripts)).toEqual(ROOT_SCRIPT);
  expect(suiteScriptOf(settingsOf({ projectFolder: "apps/web" }), scripts)).toEqual(WEB_SCRIPT);
  expect(suiteScriptOf(settingsOf({ projectFolder: "apps/web/" }), scripts)).toEqual(WEB_SCRIPT);
  // AFT-615: a folder with no script of its own: none (set up e2e), never another package's.
  expect(suiteScriptOf(settingsOf({ projectFolder: "apps/api" }), scripts)).toBeNull();
  expect(suiteScriptOf(settingsOf(), [])).toBeNull();
  // The owner's E2E command wins; "Not now" on the banner is the owner's answer too.
  expect(suiteScriptOf(settingsOf({ e2eCommand: "make e2e" }), scripts)).toBeNull();
  expect(suiteScriptOf(settingsOf({ scriptAsked: true }), scripts)).toBeNull();
});

test("Test runs only the suite itself (e2e, else test:e2e), never a helper variant listed first", () => {
  // Review finding: `e2e:install` first in package.json must not become the suite (it exits 0 with no report).
  expect(suiteScriptOf(settingsOf(), [script("", "e2e:install"), script("", "e2e:ui"), script("", "e2e")])).toEqual(script("", "e2e"));
  expect(suiteScriptOf(settingsOf(), [script("", "test:e2e:watch"), script("", "test:e2e")])).toEqual(script("", "test:e2e"));
  expect(suiteScriptOf(settingsOf(), [script("", "test:e2e"), script("", "e2e")])).toEqual(script("", "e2e"));
  // Only variants: none is run unasked (the banner still offers them).
  expect(suiteScriptOf(settingsOf(), [script("", "e2e:install"), script("", "e2e:ui"), script("apps/web", "test:e2e:ci")])).toBeNull();
  // A package with only variants is passed over for the next one with the suite.
  expect(suiteScriptOf(settingsOf(), [script("", "e2e:codegen"), script("apps/web", "e2e")])).toEqual(script("apps/web", "e2e"));
  // The folder setting's package with only a variant: none (AFT-615: never a package outside it).
  expect(suiteScriptOf(settingsOf({ projectFolder: "apps/web" }), [script("", "e2e"), script("apps/web", "e2e:ui")])).toBeNull();
});

test("a suite runs the E2E command, else the config's e2e run, else the package.json e2e script in its folder", async () => {
  const wt = tempDir("aft599-resolve-");
  writeFileSync(join(wt, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(wt, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  writeJson(join(wt, "package.json"), { name: "root", scripts: { test: "vitest" } });
  // Review: a helper variant listed before the suite is never the one run.
  writeJson(join(wt, "apps", "web", "package.json"), { name: "web", scripts: { "e2e:install": "playwright install", e2e: "playwright test" } });
  const resolve = (s: TestSettingValues, folder = "") => Effect.runPromise(resolveSuite(s, wt, folder));

  // No command, no config: the workspace's e2e script, run in its own folder (Rovenue: `pnpm e2e`).
  expect(await resolve(settingsOf())).toEqual({
    dir: join(wt, "apps", "web"),
    configFile: null,
    command: "pnpm run e2e",
    script: WEB_SCRIPT,
  });
  // Dismissed: no e2e at all (Test asks for the set-up).
  expect(await resolve(settingsOf({ scriptAsked: true }))).toBeNull();
  // The owner's command, in the folder setting.
  expect(await resolve(settingsOf({ e2eCommand: "make e2e" }))).toEqual({ dir: wt, configFile: null, command: "make e2e", script: null });
  // A config file: `e2e run`, as before.
  writeFileSync(join(wt, "e2e.config.ts"), "export default {};\n");
  expect(await resolve(settingsOf())).toEqual({
    dir: wt,
    configFile: "e2e.config.ts",
    command: await Effect.runPromise(defaultSuiteCommand(wt)),
    script: null,
  });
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

test("an e2e script is an e2e set up; with none, unit tests may stand in and a strict card skips Test to Merge", async () => {
  const root = tempDir("aft599-presence-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  const wt = join(root, "wt");
  writeJson(join(wt, "package.json"), { name: "p", scripts: { e2e: "node e2e.mjs", test: "vitest" } });
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      // The script counts: a normal card goes to Test (which runs it).
      expect(yield* e2ePresence(project.id, wt)).toEqual({ hasE2e: true, requireE2e: false, unitTestsStandIn: false });
      // Dismissed on the banner: no e2e.
      yield* Settings.set(projectKey(BOARD_E2E_SCRIPT_ASKED_KEY_PREFIX, project.id), "1");
      const none = yield* e2ePresence(project.id, wt);
      expect(none.hasE2e).toBe(false);
      expect(testSkipOf({ level: "strict", ...none })).toBeNull();
      expect(testSkipOf({ level: "normal", ...none })).toBe("no-e2e");

      // The owner lets unit tests stand in: strict cards skip Test too, and so do normal ones
      // even with e2e required.
      yield* Settings.set(projectKey(BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX, project.id), "1");
      expect((yield* readTestSettings(project.id)).unitTestsStandIn).toBe(true);
      const standIn = yield* e2ePresence(project.id, wt);
      expect(standIn).toEqual({ hasE2e: false, requireE2e: false, unitTestsStandIn: true });
      expect(testSkipOf({ level: "strict", ...standIn })).toBe("unit-tests");
      expect(testSkipOf({ level: "normal", ...standIn, requireE2e: true })).toBe("unit-tests");
      expect(testSkipOf({ level: "light", ...standIn })).toBe("light");
      // Once the project has e2e, stand-in or not, Test runs it.
      expect(testSkipOf({ level: "strict", hasE2e: true, requireE2e: false, unitTestsStandIn: true })).toBeNull();

      yield* card("strict", project.id);
      const strict = Option.getOrThrow(yield* Cards.get("strict"));
      expect(yield* skipTestWrite(strict, UNIT_TESTS_STAND_IN_LINE, true)).toBe("merge");
      expect(Option.getOrThrow(yield* Cards.get("strict")).column).toBe("merge");
      expect((yield* CardActivity.list("strict", 20)).map((l) => l.text)).toContain(UNIT_TESTS_STAND_IN_LINE);
      expect(UNIT_TESTS_STAND_IN_LINE).not.toBe(NO_E2E_TEST_SKIPPED_LINE);
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});

test("the folder setting picks the workspace script Test runs; a command set wins", async () => {
  const root = tempDir("aft599-folder-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Settings.set(projectKey(BOARD_E2E_FOLDER_KEY_PREFIX, project.id), "apps/web");
      const s = yield* readTestSettings(project.id);
      expect(suiteScriptOf(s, [ROOT_SCRIPT, WEB_SCRIPT])).toEqual(WEB_SCRIPT);
      yield* Settings.set(projectKey(BOARD_E2E_COMMAND_KEY_PREFIX, project.id), "make e2e");
      expect(suiteScriptOf(yield* readTestSettings(project.id), [ROOT_SCRIPT, WEB_SCRIPT])).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});

test("AFT-615: a held strict card that skips Test says it waits in Merge for the owner", async () => {
  const root = tempDir("aft615-hold-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* card("held", project.id);
      yield* Cards.setRisk("held", JSON.stringify({ level: "strict", reasons: ["auth"], ownerApproval: true }));
      const held = Option.getOrThrow(yield* Cards.get("held"));
      expect(yield* skipTestWrite(held, UNIT_TESTS_STAND_IN_LINE, true)).toBe("merge");
      const after = Option.getOrThrow(yield* Cards.get("held"));
      expect(after.column).toBe("merge");
      expect(after.mergeState).toBeNull();
      const lines = (yield* CardActivity.list("held", 20)).map((l) => l.text);
      expect(lines).toContain(UNIT_TESTS_STAND_IN_LINE);
      expect(lines).toContain(STRICT_OWNER_HOLD_NO_E2E_LINE);
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});

test("AFT-615: with the e2e folder set, a script in another package is never the suite", () => {
  const settings = { e2eCommand: "", projectFolder: "apps/web", scriptAsked: false };
  const api = { ...WEB_SCRIPT, folder: "packages/api", command: "pnpm --dir packages/api e2e" };
  expect(suiteScriptOf(settings, [ROOT_SCRIPT, api])).toBeNull();
  const nested = { ...WEB_SCRIPT, folder: "apps/web/e2e", command: "pnpm --dir apps/web/e2e e2e" };
  expect(suiteScriptOf(settings, [ROOT_SCRIPT, api, nested])).toEqual(nested);
  expect(suiteScriptOf({ ...settings, projectFolder: "" }, [ROOT_SCRIPT, api])).toEqual(ROOT_SCRIPT);
});

test("unit tests standing in is the owner's setting: a paired non-owner is refused", () => {
  expect(touchesOwnerOnlyTestSettings({ unitTestsStandIn: true })).toBe(true);
});

test("a run id is lowercase letters and digits, new each time", () => {
  const a = newRunId();
  expect(a).toMatch(/^r[0-9a-f]{16}$/);
  expect(newRunId()).not.toBe(a);
});

test("every check run gets its own AFTERMATH_RUN_ID", async () => {
  const dir = tempDir("aft599-check-");
  const check = (n: number) =>
    Effect.runPromise(runCheck({ cwd: dir, command: `test -n "$${AFTERMATH_RUN_ID_ENV}" && printf %s "$${AFTERMATH_RUN_ID_ENV}" > id${n}`, sandbox: null }));
  const [one, two] = await Promise.all([check(1), check(2)]);
  expect(one.kind).toBe("passed");
  expect(two.kind).toBe("passed");
  const id1 = readFileSync(join(dir, "id1"), "utf8");
  const id2 = readFileSync(join(dir, "id2"), "utf8");
  expect(id1).toMatch(/^r[0-9a-f]{16}$/);
  expect(id2).toMatch(/^r[0-9a-f]{16}$/);
  expect(id1).not.toBe(id2);
});

test("every suite run gets its own AFTERMATH_RUN_ID, sandboxed env or not", async () => {
  const root = runs.root("aft599-suite-");
  const worktree = join(root, "wt");
  mkdirSync(worktree, { recursive: true });
  const script = join(root, "suite.cjs");
  const doc = {
    schemaVersion: "report-1",
    run: { results: [{ titlePath: ["t"], file: "a.spec.ts", status: "passed", attempts: [{}] }], summary: { selected: 1, passed: 1, failed: 0, flaky: 0 } },
  };
  writeFileSync(
    script,
    `${runs.guard()}
const fs = require("node:fs"); const path = require("node:path");
const out = process.argv[process.argv.indexOf("--output") + 1];
fs.mkdirSync(out, { recursive: true });
fs.appendFileSync(${JSON.stringify(join(root, "ids.txt"))}, String(process.env.${AFTERMATH_RUN_ID_ENV}) + "\\n");
fs.writeFileSync(path.join(out, "report.json"), JSON.stringify(${JSON.stringify(doc)}));
process.exit(0);`,
  );
  const suite = (n: number) =>
    runs.run(
      runSuite({
        cwd: worktree,
        command: `'${process.execPath}' '${script}'`,
        outputRel: `.aftermath/e2e/run${n}`,
        reportDir: join(root, `kept${n}`),
        timeoutMs: 30_000,
        app: null,
        sandbox: null,
      }),
    );
  const outcomes = await Promise.all([suite(1), suite(2)]);
  expect(outcomes.map((o) => o.kind)).toEqual(["passed", "passed"]);
  const ids = readFileSync(join(root, "ids.txt"), "utf8").trim().split("\n");
  expect(ids).toHaveLength(2);
  for (const id of ids) expect(id).toMatch(/^r[0-9a-f]{16}$/);
  expect(ids[0]).not.toBe(ids[1]);
});

test("the e2e set-up guidance and the Set up e2e card tell the project to keep its test state per run", () => {
  expect(PER_RUN_RESOURCES_GUIDANCE).toContain(AFTERMATH_RUN_ID_ENV);
  expect(setupPrompt({ title: "Auth", description: "" })).toContain(PER_RUN_RESOURCES_GUIDANCE);
  const brief = setUpE2eCardBrief("BRO-3");
  expect(brief).toContain("BRO-3");
  expect(brief).toContain(PER_RUN_RESOURCES_GUIDANCE);
  expect(brief).toMatch(/^Goal: .*\n\nWhy: .*\n\nDone: /s);
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

test("a card that removes its project's e2e script does not skip Test: the script is read at the base too", async () => {
  const root = tempDir("aft599-base-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  const wt = join(root, "wt");
  mkdirSync(wt);
  git(wt, "init", "-q", "-b", "main");
  writeFileSync(join(wt, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  writeFileSync(join(wt, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
  writeJson(join(wt, "package.json"), { name: "root", scripts: { test: "vitest" } });
  writeJson(join(wt, "apps", "web", "package.json"), { name: "web", scripts: { e2e: "playwright test" } });
  git(wt, "add", ".");
  git(wt, "commit", "-q", "-m", "base with an e2e script in a workspace");
  const baseSha = git(wt, "rev-parse", "HEAD");
  // The base's scripts, read from git as from disk.
  expect(await e2eScriptsAtCommit(wt, baseSha)).toEqual(await discoverE2eScripts(wt));
  expect(await e2eScriptsAtCommit(wt, baseSha)).toEqual([{ folder: "apps/web", script: "e2e", command: "pnpm run e2e" }]);
  // The card renames the script (committed, as lightCommit would).
  writeJson(join(wt, "apps", "web", "package.json"), { name: "web", scripts: { integration: "playwright test" } });
  git(wt, "commit", "-qam", "card: rename the e2e script");
  expect(await discoverE2eScripts(wt)).toEqual([]);
  // An unreadable base: no scripts from it.
  expect(await e2eScriptsAtCommit(wt, "0".repeat(40))).toEqual([]);

  await Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      // The worktree alone has no e2e any more…
      expect((yield* e2ePresence(project.id, wt)).hasE2e).toBe(false);
      // …but its base had the script: the card goes to Test, normal or (with unit tests standing in) strict.
      yield* Settings.set(projectKey(BOARD_UNIT_TESTS_STAND_IN_KEY_PREFIX, project.id), "1");
      const presence = yield* e2ePresence(project.id, wt, baseSha);
      expect(presence.hasE2e).toBe(true);
      expect(testSkipOf({ level: "normal", ...presence })).toBeNull();
      expect(testSkipOf({ level: "strict", ...presence })).toBeNull();
      // A base with no script either: no e2e, unit tests stand in.
      const bare = git(wt, "rev-parse", "HEAD");
      expect(testSkipOf({ level: "strict", ...(yield* e2ePresence(project.id, wt, bare)) })).toBe("unit-tests");
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
  );
});
