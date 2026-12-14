import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Logger } from "effect";
import { afterAll, beforeAll, beforeEach, expect } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import {
  fetchRecord,
  fetchUpstream,
  isAllowedRemoteUrl,
  originUrl,
  protocolFlags,
  RemoteError,
  refspecsWriteOnlyRemoteRefs,
  resetFetchRecords,
} from "./remote.js";
import { projectGitStatus } from "./status.js";

/** C2 §1, §6: the network runner. A local bare repo stands in for the remote (test-only `file`). */

let dir = "";
let bare = "";
let seed = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
  });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

const commit = (cwd: string, name: string) => {
  writeFileSync(join(cwd, name), `${name}\n`);
  git(cwd, "add", name);
  git(cwd, "commit", "-q", "-m", name);
  return out(cwd, "rev-parse", "HEAD");
};

/** A fresh clone of the bare remote: on `main`, tracking `origin/main`. */
const project = () => {
  n += 1;
  const path = join(dir, `p${n}`);
  git(dir, "clone", "-q", bare, path);
  return path;
};

/** The typed failure (a success fails the test). */
const failure = <A>(effect: Effect.Effect<A, RemoteError>): Promise<RemoteError> =>
  Effect.runPromise(Effect.flip(effect));

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-remote-")));
  bare = join(dir, "remote.git");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  seed = join(dir, "seed");
  git(dir, "clone", "-q", bare, seed);
  git(seed, "checkout", "-q", "-b", "main");
  commit(seed, "a.txt");
  git(seed, "push", "-q", "origin", "main");
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => resetFetchRecords());

test("fetch updates the remote-tracking ref only; local branch, HEAD and files stay", async () => {
  const p = project();
  const before = out(p, "rev-parse", "HEAD");
  const next = commit(seed, `b${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  const result = await Effect.runPromise(fetchUpstream(p, { testAllowFileProtocol: true }));
  expect(result.remote).toBe("origin");
  expect(out(p, "rev-parse", "refs/remotes/origin/main")).toBe(next);
  expect(out(p, "rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(p, `b${n}.txt`))).toBe(false);
  expect(fetchRecord(p)).toEqual({ okAt: result.at, error: null });
  const status = await Effect.runPromise(projectGitStatus(p));
  expect(status).toMatchObject({ state: "branch", behind: 1, ahead: 0, fetchError: null });
  if (status.state === "branch") expect(status.lastFetchAt).toBeGreaterThanOrEqual(result.at - 1000);
});

test("the remote comes from branch.<b>.remote, not an assumed origin", async () => {
  const p = project();
  git(p, "remote", "rename", "origin", "upstream");
  const next = commit(seed, `c${n}.txt`);
  git(seed, "push", "-q", "origin", "main");
  const result = await Effect.runPromise(fetchUpstream(p, { testAllowFileProtocol: true }));
  expect(result.remote).toBe("upstream");
  expect(out(p, "rev-parse", "refs/remotes/upstream/main")).toBe(next);
});

test("production refuses a local path / file:// remote before any transport", async () => {
  const p = project();
  const e1 = (await failure(fetchUpstream(p)));
  expect(e1.reason).toBe("refused-url");
  git(p, "remote", "set-url", "origin", `file://${bare}`);
  const e2 = (await failure(fetchUpstream(p)));
  expect(e2.reason).toBe("refused-url");
  expect(fetchRecord(p).error).toBe(e2.message);
});

test("an ext:: remote never runs its command, even with the test option", async () => {
  const p = project();
  const marker = join(dir, `ext-ran-${n}`);
  git(p, "remote", "set-url", "origin", `ext::sh -c touch% ${marker}`);
  const e = (await failure(fetchUpstream(p, { testAllowFileProtocol: true })));
  expect(e.reason).toBe("refused-url");
  expect(existsSync(marker)).toBe(false);
});

test("an insteadOf rewrite to a local path is refused (the URL git would use is checked)", async () => {
  const p = project();
  git(p, "remote", "set-url", "origin", "https://example.invalid/repo.git");
  git(p, "config", "url.file://.insteadOf", "https://example.invalid/");
  const e = (await failure(fetchUpstream(p)));
  expect(e.reason).toBe("refused-url");
});

test("git itself refuses file and ext under the network flags (not just the URL check)", () => {
  const p = project();
  const run = (url: string) =>
    spawnSync("git", ["-C", p, ...protocolFlags("network"), "fetch", url], {
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  const file = run(`file://${bare}`);
  expect(file.status).not.toBe(0);
  expect(file.stderr).toMatch(/transport 'file' not allowed/);
  const marker = join(dir, `ext-raw-${n}`);
  const ext = run(`ext::sh -c touch% ${marker}`);
  expect(ext.status).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
  // The test option opens `file` only, and only in network mode.
  expect(protocolFlags("network", true)).toContain("protocol.file.allow=always");
  expect(protocolFlags("local", true)).not.toContain("protocol.file.allow=always");
  expect(protocolFlags("local")).not.toContain("protocol.https.allow=always");
});

test("a failing fetch is a RemoteError with git's message, kept as fetchError; success clears it", async () => {
  const p = project();
  git(p, "remote", "set-url", "origin", join(p, "nowhere.git"));
  const e = (await failure(fetchUpstream(p, { testAllowFileProtocol: true })));
  expect(e.reason).toBe("git-error");
  expect(e.message).toMatch(/does not appear to be a git repository|not found|No such file/i);
  expect(e.message).not.toContain(p);
  expect(e.message).toContain("<path>/nowhere.git");
  const status = await Effect.runPromise(projectGitStatus(p));
  expect(status).toMatchObject({ state: "branch", fetchError: e.message });
  git(p, "remote", "set-url", "origin", bare);
  await Effect.runPromise(fetchUpstream(p, { testAllowFileProtocol: true }));
  expect(fetchRecord(p).error).toBeNull();
});

test("nothing to fetch: detached, no upstream, a local-branch upstream", async () => {
  const p = project();
  git(p, "checkout", "-q", "-b", "side");
  expect((await failure(fetchUpstream(p, { testAllowFileProtocol: true }))).reason).toBe(
    "no-upstream",
  );
  git(p, "branch", "-q", "--set-upstream-to=main");
  expect(await Effect.runPromise(fetchUpstream(p, { testAllowFileProtocol: true }))).toMatchObject({ remote: null });
  git(p, "checkout", "-q", "--detach");
  expect((await failure(fetchUpstream(p, { testAllowFileProtocol: true }))).reason).toBe(
    "detached",
  );
  expect(fetchRecord(p)).toEqual({ okAt: null, error: null });
});

test("not a repo / an unsafe repo: no fetch", async () => {
  const plain = join(dir, "plain");
  execFileSync("mkdir", ["-p", plain]);
  expect((await failure(fetchUpstream(plain))).reason).toBe("no-git");
  const p = project();
  git(p, "worktree", "add", "-q", join(dir, `linked-${n}`), "-b", `linked-${n}`);
  expect((await failure(fetchUpstream(join(dir, `linked-${n}`)))).reason).toBe("unsafe-repo");
});

/** Runs `effect` with a logger that keeps every line's message. */
const logged = async <A, E>(effect: Effect.Effect<A, E>): Promise<string[]> => {
  const lines: string[] = [];
  const capture = Logger.make((o) => lines.push(JSON.stringify(o.message)));
  await Effect.runPromise(effect.pipe(Effect.exit, Effect.provide(Logger.layer([capture]))));
  return lines;
};

test("no git, no upstream, detached: normal states, nothing logged; a real failure still logs", async () => {
  const plain = join(dir, "plain-quiet");
  execFileSync("mkdir", ["-p", plain]);
  expect(await logged(fetchUpstream(plain))).toEqual([]);
  const p = project();
  git(p, "checkout", "-q", "-b", "side-quiet");
  expect(await logged(fetchUpstream(p, { testAllowFileProtocol: true }))).toEqual([]);
  git(p, "checkout", "-q", "--detach");
  expect(await logged(fetchUpstream(p, { testAllowFileProtocol: true }))).toEqual([]);
  const q = project();
  const lines = await logged(fetchUpstream(q));
  expect(lines.some((l) => l.includes("git fetch failed"))).toBe(true);
});

test("a refspec writing local branches is refused before fetching; nothing moves", async () => {
  const p = project();
  git(p, "branch", "-q", "other");
  const other = out(p, "rev-parse", "other");
  commit(seed, `m${n}.txt`);
  git(seed, "push", "-q", "origin", "main:other");
  git(p, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
  const e = await failure(fetchUpstream(p, { testAllowFileProtocol: true }));
  expect(e.reason).toBe("refused-refspec");
  expect(out(p, "rev-parse", "other")).toBe(other);
  expect(fetchRecord(p).error).toBe(e.message);
});

test("a remote.<r>.vcs helper is refused", async () => {
  const p = project();
  git(p, "config", "remote.origin.vcs", "testhelper");
  expect((await failure(fetchUpstream(p, { testAllowFileProtocol: true }))).reason).toBe("refused-url");
});

test("refspecs: only remote-tracking destinations", () => {
  expect(refspecsWriteOnlyRemoteRefs(["+refs/heads/*:refs/remotes/origin/*"])).toBe(true);
  expect(refspecsWriteOnlyRemoteRefs([""])).toBe(true);
  expect(refspecsWriteOnlyRemoteRefs(["^refs/heads/tmp/*", "refs/heads/main"])).toBe(true);
  expect(refspecsWriteOnlyRemoteRefs(["refs/heads/main:"])).toBe(true);
  expect(refspecsWriteOnlyRemoteRefs(["+refs/heads/*:refs/heads/*"])).toBe(false);
  expect(refspecsWriteOnlyRemoteRefs(["refs/heads/main:refs/tags/x"])).toBe(false);
  expect(refspecsWriteOnlyRemoteRefs(["+refs/*:refs/*"])).toBe(false);
  expect(refspecsWriteOnlyRemoteRefs(["refs/heads/a:refs/remotes/../heads/a"])).toBe(false);
});

test("allowed URLs: https and ssh only", () => {
  expect(isAllowedRemoteUrl("https://github.com/a/b.git")).toBe(true);
  expect(isAllowedRemoteUrl("ssh://git@github.com/a/b.git")).toBe(true);
  expect(isAllowedRemoteUrl("git@github.com:a/b.git")).toBe(true);
  expect(isAllowedRemoteUrl("github.com:a/b.git")).toBe(true);
  expect(isAllowedRemoteUrl("http://example.com/a.git")).toBe(false);
  expect(isAllowedRemoteUrl("git://example.com/a.git")).toBe(false);
  expect(isAllowedRemoteUrl("file:///srv/a.git")).toBe(false);
  expect(isAllowedRemoteUrl("/srv/a.git")).toBe(false);
  expect(isAllowedRemoteUrl("./a.git")).toBe(false);
  expect(isAllowedRemoteUrl("ext::sh -c id")).toBe(false);
  expect(isAllowedRemoteUrl("persistent-https::https://x/a")).toBe(false);
  expect(isAllowedRemoteUrl("origin")).toBe(false);
  expect(isAllowedRemoteUrl("file:///srv/a.git", true)).toBe(true);
  expect(isAllowedRemoteUrl("/srv/a.git", true)).toBe(true);
});

test("originUrl: the configured origin, read locally; null without one or outside a checkout", async () => {
  const path = project();
  expect(await Effect.runPromise(originUrl(path))).toBe(bare);
  git(path, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  expect(await Effect.runPromise(originUrl(path))).toBe("git@github.com:acme/app.git");
  git(path, "remote", "remove", "origin");
  expect(await Effect.runPromise(originUrl(path))).toBeNull();
  expect(await Effect.runPromise(originUrl(join(dir, "nowhere")))).toBeNull();
});
