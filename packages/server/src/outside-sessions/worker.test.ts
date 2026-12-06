import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { gitTest } from "../test-support/git-test.js";
import { writeFixtureSession } from "../test-support/outside-session-fixture.js";
import { elsewhereOf } from "./service.js";
import { readerEnv, workerSessionReader } from "./worker.js";

/**
 * Agent import (spec §3): the SDK's own readers, in a worker with only the account's
 * CLAUDE_CONFIG_DIR, read a fixture transcript. The server's env is never changed.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const temp = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

const TERMINAL = "0b7e2c1a-1d2e-4f3a-8b4c-5d6e7f8a9b01";
const PROGRAMMATIC = "0b7e2c1a-1d2e-4f3a-8b4c-5d6e7f8a9b02";

test("readerEnv holds only the account's config dir; the default account gets none", () => {
  expect(readerEnv({ configDir: null })).toEqual({});
  expect(readerEnv({ configDir: "/x/config" })).toEqual({ CLAUDE_CONFIG_DIR: "/x/config" });
});

test("lists, reads and forks a terminal session through the SDK; programmatic sessions stay out", async () => {
  const configDir = temp("outside-cfg-");
  const project = temp("outside-proj-");
  writeFixtureSession({ configDir, cwd: project, sessionId: TERMINAL, prompt: "Fix the login bug", reply: "Fixed.", branch: "feature/login" });
  writeFixtureSession({ configDir, cwd: project, sessionId: PROGRAMMATIC, entrypoint: "sdk-ts", prompt: "SDK turn", reply: "ok" });
  const before = process.env.CLAUDE_CONFIG_DIR;
  const reader = workerSessionReader();
  const account = { configDir };

  const list = await reader.list(account, project);
  expect(list.map((s) => s.sessionId)).toEqual([TERMINAL]);
  expect(list[0]?.gitBranch).toBe("feature/login");
  expect(list[0]?.summary).toBe("Fix the login bug");

  const info = await reader.info(account, project, TERMINAL);
  expect(info?.sessionId).toBe(TERMINAL);

  const messages = await reader.messages(account, project, TERMINAL, 0);
  expect(messages.map((m) => m.type)).toEqual(["user", "assistant", "user", "assistant"]);
  expect((await reader.messages(account, project, TERMINAL, 2)).length).toBe(2);

  // An import's read: only the newest messages come back, with the session's total.
  const tail = await reader.tail(account, project, TERMINAL, 2);
  expect(tail.total).toBe(4);
  expect(tail.messages.map((m) => m.type)).toEqual(["user", "assistant"]);
  expect(tail.messages[1]?.uuid).toBe(messages[3]?.uuid);

  const forked = await reader.fork(account, project, TERMINAL);
  expect(forked).not.toBe(TERMINAL);
  expect((await reader.messages(account, project, forked, 0)).length).toBe(4);

  // Another account's config dir does not see it.
  expect(await reader.list({ configDir: temp("outside-other-") }, project)).toEqual([]);
  expect(process.env.CLAUDE_CONFIG_DIR).toBe(before);
}, 60_000);

test("a missing session reads as null info and no messages", async () => {
  const configDir = temp("outside-cfg-");
  const project = temp("outside-proj-");
  const reader = workerSessionReader();
  expect(await reader.info({ configDir }, project, TERMINAL)).toBeNull();
  expect(await reader.messages({ configDir }, project, TERMINAL, 0)).toEqual([]);
}, 60_000);

gitTest("a session from a sibling git worktree is listed for the root with its own cwd (so it is marked elsewhere)", async () => {
  const configDir = temp("outside-cfg-");
  const parent = temp("outside-repo-");
  const root = join(parent, "repo");
  mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", ...args], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(root, "a.txt"), "a\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const sibling = join(parent, "repo-feat");
  git("worktree", "add", "-q", "-b", "feat", sibling);
  writeFixtureSession({ configDir, cwd: realpathSync(sibling), sessionId: TERMINAL, prompt: "feature", reply: "ok", branch: "feat" });
  const list = await workerSessionReader().list({ configDir }, root);
  expect(list.map((s) => s.sessionId)).toEqual([TERMINAL]);
  expect(elsewhereOf(root, list[0]?.cwd)).toBe("../repo-feat");
  // The readers find it from the root too (the import's info read, before it refuses).
  expect((await workerSessionReader().info({ configDir }, root, TERMINAL))?.sessionId).toBe(TERMINAL);
}, 60_000);
