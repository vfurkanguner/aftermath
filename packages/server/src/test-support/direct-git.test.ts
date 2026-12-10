import { delimiter } from "node:path";
import { afterEach, expect, test } from "vite-plus/test";
import { DIRECT_GIT_ENV, useDirectGit } from "./direct-git.js";

/*
 * Follow-ups batch 4: the direct git is resolved once per run (globalSetup) and each test file's
 * setup only reads the cached answer, never spawning xcode-select and `git --version` again.
 */

const saved = { path: process.env.PATH, cached: process.env[DIRECT_GIT_ENV] };
afterEach(() => {
  process.env.PATH = saved.path;
  if (saved.cached === undefined) delete process.env[DIRECT_GIT_ENV];
  else process.env[DIRECT_GIT_ENV] = saved.cached;
});

const never = () => {
  throw new Error("resolved again despite the cached answer");
};

test("the global setup cached the answer for this worker", () => {
  expect(process.env[DIRECT_GIT_ENV]).toBeDefined();
});

test("a cached dir goes first on PATH without resolving, once", () => {
  process.env[DIRECT_GIT_ENV] = "/cached/git-dir";
  process.env.PATH = `/usr/bin${delimiter}/bin`;
  useDirectGit(never);
  useDirectGit(never);
  expect(process.env.PATH).toBe(`/cached/git-dir${delimiter}/usr/bin${delimiter}/bin`);
});

test("a cached 'none' leaves PATH alone without resolving", () => {
  process.env[DIRECT_GIT_ENV] = "";
  process.env.PATH = "/usr/bin";
  useDirectGit(never);
  expect(process.env.PATH).toBe("/usr/bin");
});

test("with nothing cached it resolves once and caches the answer, none included", () => {
  let calls = 0;
  delete process.env[DIRECT_GIT_ENV];
  process.env.PATH = "/usr/bin";
  useDirectGit(() => {
    calls += 1;
    return null;
  });
  useDirectGit(never);
  expect(calls).toBe(1);
  expect(process.env[DIRECT_GIT_ENV]).toBe("");
  expect(process.env.PATH).toBe("/usr/bin");
});
