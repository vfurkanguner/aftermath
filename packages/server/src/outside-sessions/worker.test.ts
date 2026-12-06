import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { writeFixtureSession } from "../test-support/outside-session-fixture.js";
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
