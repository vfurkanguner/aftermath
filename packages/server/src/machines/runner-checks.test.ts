import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { WebSocketServer } from "ws";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";
import { gitTest as test } from "../test-support/git-test.js";
import type { HostLink } from "../remote/link-manager.js";
import {
  callRunnerOverLink,
  gitBundle,
  makeRunnerCheckHost,
  outcomeOfResult,
  pruneCache,
  runnerCheckPolicy,
  runnerRootFor,
  type RunMergeCheckPayload,
  runnerRepoKey,
  runnerResultOf,
  runRemoteCheck,
} from "./runner-checks.js";

/* AFT-629: a merge check on a runner machine: the link's ask, the runner's cache and tree. */

vi.setConfig({ testTimeout: 30_000 });

let dir = "";
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-runner-checks-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: ["ignore", "pipe", "pipe"] },
  )
    .toString()
    .trim();

const payload = (over: Partial<RunMergeCheckPayload> = {}): RunMergeCheckPayload => ({
  repoKey: runnerRepoKey("p"),
  sha: "a".repeat(40),
  bundle: null,
  dir: "",
  command: "true",
  env: {},
  packageManager: "pnpm",
  timeoutMs: 60_000,
  ...over,
});

// ---------------------------------------------------------------- the link

const servers: WebSocketServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

/** A runner's RPC socket on loopback: `answer` gets each request (and its socket). */
const fakeRunner = async (
  answer: (req: { id: string; tag: string; payload: unknown }, ws: import("ws").WebSocket) => void,
) => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  servers.push(server);
  await new Promise((r) => server.once("listening", r));
  server.on("connection", (ws) =>
    ws.on("message", (data) =>
      answer(JSON.parse(String(data)) as { id: string; tag: string; payload: unknown }, ws),
    ),
  );
  const port = (server.address() as { port: number }).port;
  let acquired = 0;
  const link = {
    verifiedSocket: async () => ({
      socket: connect(port, "127.0.0.1"),
      route: { kind: "lan", address: "127.0.0.1", port },
    }),
    signedHeaders: () => ({}),
    acquire: () => {
      acquired += 1;
      return () => void (acquired -= 1);
    },
  } as unknown as HostLink;
  return { link, held: () => acquired };
};

describe("callRunnerOverLink", () => {
  test("sends RunMergeCheck and reads the runner's answer; the link is released after", async () => {
    let asked: { tag: string; payload: unknown } | undefined;
    const r = await fakeRunner((req, ws) => {
      asked = req;
      ws.send(
        JSON.stringify({
          _tag: "Exit",
          requestId: req.id,
          exit: {
            _tag: "Success",
            value: { kind: "failed", exitCode: 2, tail: "boom", timedOut: false },
          },
        }),
      );
    });
    const out = await callRunnerOverLink(async () => r.link)("box", payload());
    expect(out).toEqual({
      kind: "answer",
      result: { kind: "failed", exitCode: 2, tail: "boom", timedOut: false },
    });
    expect(asked?.tag).toBe("RunMergeCheck");
    expect(r.held()).toBe(0);
  });

  test("a link that drops during the check is lost (never a check outcome)", async () => {
    const r = await fakeRunner((_req, ws) => setTimeout(() => ws.terminate(), 50));
    const out = await callRunnerOverLink(async () => r.link)("box", payload());
    expect(out).toEqual({
      kind: "lost",
      detail: "the link to the runner machine closed during the check",
    });
    expect(r.held()).toBe(0);
  });

  test("no link, or a runner that cannot be reached, is lost", async () => {
    expect(await callRunnerOverLink(async () => undefined)("box", payload())).toEqual({
      kind: "lost",
      detail: "no link to the runner machine",
    });
    const unreachable = {
      verifiedSocket: () => Promise.reject(new Error("no route")),
      acquire: () => () => {},
    } as unknown as HostLink;
    expect(await callRunnerOverLink(async () => unreachable)("box", payload())).toEqual({
      kind: "lost",
      detail: "the runner machine could not be reached: no route",
    });
  });

  test("an older runner without RunMergeCheck answers an error: unavailable, not lost", async () => {
    const r = await fakeRunner((req, ws) =>
      ws.send(
        JSON.stringify({ _tag: "Exit", requestId: req.id, exit: { _tag: "Failure", cause: [] } }),
      ),
    );
    const out = await callRunnerOverLink(async () => r.link)("box", payload());
    expect(out).toEqual({
      kind: "answer",
      result: {
        kind: "unavailable",
        detail: "the runner machine cannot run merge checks (update Aftermath there)",
      },
    });
  });

  test("the merge stopping closes the socket (the runner stops the check)", async () => {
    let closed = false;
    const r = await fakeRunner((_req, ws) => ws.once("close", () => (closed = true)));
    const ctl = new AbortController();
    const pending = callRunnerOverLink(async () => r.link)("box", payload(), ctl.signal);
    await new Promise((res) => setTimeout(res, 100));
    ctl.abort();
    expect(await pending).toEqual({ kind: "lost", detail: "stopped" });
    await vi.waitFor(() => expect(closed).toBe(true));
  });
});

describe("runnerResultOf / outcomeOfResult", () => {
  test("reads answers loosely and maps them to check outcomes", () => {
    expect(runnerResultOf({ kind: "nope" })).toBeUndefined();
    expect(runnerResultOf({ kind: "missing", haves: ["x", "b".repeat(40)] })).toEqual({
      kind: "missing",
      haves: ["b".repeat(40)],
    });
    expect(
      outcomeOfResult({
        kind: "passed",
        skipsText: JSON.stringify({ count: 1, tests: [{ name: "t", reason: "r" }] }),
      }),
    ).toEqual({
      kind: "passed",
      skips: { count: 1, tests: [{ name: "t", reason: "r" }] },
    });
    expect(outcomeOfResult({ kind: "passed", skipsText: "" })).toEqual({ kind: "passed" });
    expect(outcomeOfResult({ kind: "missing", haves: [] }).kind).toBe("unavailable");
  });
});

// ---------------------------------------------------------------- the runner

describe("makeRunnerCheckHost", () => {
  const project = () => {
    const root = mkdtempSync(join(dir, "proj-"));
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "a.txt"), "a\n");
    git(root, "add", "a.txt");
    git(root, "commit", "-q", "-m", "a");
    return root;
  };
  const commit = (root: string, name: string) => {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), `${name}\n`);
    git(root, "add", name);
    git(root, "commit", "-q", "-m", name);
    return git(root, "rev-parse", "HEAD");
  };

  test("keeps the project's history: a later commit is sent as a thin bundle against what it holds", async () => {
    const root = project();
    const first = git(root, "rev-parse", "HEAD");
    const seen: string[] = [];
    const host = makeRunnerCheckHost({
      root: mkdtempSync(join(dir, "runner-")),
      policy: async () => null,
      install: async () => ({ ok: true }),
      runCheck: (spec) =>
        Effect.sync(
          () => (seen.push(git(spec.cwd, "rev-parse", "HEAD")), { kind: "passed" as const }),
        ),
    });
    const payloads: RunMergeCheckPayload[] = [];
    const call = async (_m: string, p: RunMergeCheckPayload) => (
      payloads.push(p),
      { kind: "answer" as const, result: await host.run(p) }
    );
    const spec = {
      repoKey: runnerRepoKey("p"),
      treePath: root,
      dir: "",
      command: "true",
      env: {},
      packageManager: "pnpm" as const,
      timeoutMs: 60_000,
    };
    expect(await runRemoteCheck(call, gitBundle, "box", { ...spec, sha: first })).toEqual({
      kind: "passed",
    });
    // The same commit again: no bundle needed.
    expect(await runRemoteCheck(call, gitBundle, "box", { ...spec, sha: first })).toEqual({
      kind: "passed",
    });
    const second = commit(root, "b.txt");
    expect(await runRemoteCheck(call, gitBundle, "box", { ...spec, sha: second })).toEqual({
      kind: "passed",
    });
    expect(seen).toEqual([first, first, second]);
    expect(payloads.map((p) => p.bundle !== null)).toEqual([false, true, false, false, true]);
    // The second bundle is thin: it needs the first commit, which the runner already held.
    const file = join(dir, `thin-${Date.now()}.bundle`);
    writeFileSync(file, Buffer.from(payloads[4]!.bundle!, "base64"));
    expect(execFileSync("git", ["bundle", "list-heads", file], { cwd: root }).toString()).toContain(
      second,
    );
    expect(
      execFileSync("git", ["bundle", "verify", file], {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe"],
      }).toString(),
    ).toContain(first);
  });

  test("refuses a malformed ask, a folder outside the tree, and says when its sandbox is unavailable", async () => {
    const root = project();
    const sha = git(root, "rev-parse", "HEAD");
    const ran: string[] = [];
    const host = makeRunnerCheckHost({
      root: mkdtempSync(join(dir, "runner-")),
      policy: async () => undefined,
      install: async () => ({ ok: true }),
      runCheck: (spec) => Effect.sync(() => (ran.push(spec.command), { kind: "passed" as const })),
    });
    expect(await host.run(payload({ repoKey: "../x" }))).toEqual({
      kind: "unavailable",
      detail: "the request is malformed",
    });
    expect(await host.run(payload({ dir: "../../etc" }))).toEqual({
      kind: "unavailable",
      detail: "the request is malformed",
    });
    expect(await host.run(payload({ packageManager: "rm -rf" }))).toEqual({
      kind: "unavailable",
      detail: "the request is malformed",
    });
    const bundle = await gitBundle(root, []);
    if (!bundle.ok) throw new Error(bundle.why);
    expect(await host.run(payload({ sha, bundle: bundle.base64 }))).toEqual({
      kind: "unavailable",
      detail: "the runner's check sandbox is unavailable",
    });
    expect(ran).toEqual([]);
  });

  test("an install the card's lockfile broke is the card's failure; any other install failure the runner's", async () => {
    const root = project();
    const sha = git(root, "rev-parse", "HEAD");
    const bundle = await gitBundle(root, []);
    if (!bundle.ok) throw new Error(bundle.why);
    const hostWith = (card: boolean) =>
      makeRunnerCheckHost({
        root: mkdtempSync(join(dir, "runner-")),
        policy: async () => null,
        install: async () => ({ ok: false, tail: "ERR_PNPM_OUTDATED_LOCKFILE", card }),
      });
    expect(await hostWith(true).run(payload({ sha, bundle: bundle.base64 }))).toEqual({
      kind: "failed",
      exitCode: 1,
      tail: "ERR_PNPM_OUTDATED_LOCKFILE",
      timedOut: false,
    });
    expect((await hostWith(false).run(payload({ sha, bundle: bundle.base64 }))).kind).toBe(
      "unavailable",
    );
  });
});

describe("the runner's real check sandbox", () => {
  test("is built for a tree the runner made (beside the data dir, a clone with its own .git), and the tree is readable under it", async () => {
    const root = realpathSync(mkdtempSync(join(dir, "proj-real-")));
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "a.txt"), "a\n");
    git(root, "add", "a.txt");
    git(root, "commit", "-q", "-m", "a");
    const sha = git(root, "rev-parse", "HEAD");
    const dataDir = join(dir, `data-${Date.now()}`);
    mkdirSync(dataDir);
    const runnerRoot = runnerRootFor(dataDir);
    expect(runnerRoot.startsWith(`${dataDir}/`)).toBe(false);
    const seen: Array<{ policy: unknown; cwd: string; gitIsDir: boolean }> = [];
    const host = makeRunnerCheckHost({
      root: runnerRoot,
      // The very factory http.ts uses.
      policy: async (tree, cwd) =>
        runnerCheckPolicy({ tree, cwd, prefs: { extraWritePaths: [] }, home: homedir(), accountConfigDirs: [], dataDir }),
      install: async () => ({ ok: true }),
      runCheck: (spec) =>
        Effect.sync(() => {
          seen.push({ policy: spec.sandbox, cwd: realpathSync(spec.cwd), gitIsDir: statSync(join(spec.cwd, ".git")).isDirectory() });
          return { kind: "passed" as const };
        }),
    });
    const bundle = await gitBundle(root, []);
    if (!bundle.ok) throw new Error(bundle.why);
    expect(await host.run(payload({ sha, bundle: bundle.base64 }))).toEqual({ kind: "passed", skipsText: "" });
    expect(seen).toHaveLength(1);
    const policy = seen[0]!.policy as { denyRead: ReadonlyArray<string>; allowWrite: ReadonlyArray<string> } | undefined;
    expect(policy).toBeDefined();
    expect(seen[0]!.gitIsDir).toBe(true);
    const tree = seen[0]!.cwd;
    // The check can read and write its own tree: no denied folder holds it.
    expect(policy!.denyRead.some((d) => tree === d || tree.startsWith(`${d}/`))).toBe(false);
    expect(policy!.allowWrite).toContain(tree);
  });
});

describe("pruneCache", () => {
  test("keeps the newest commits the runner was sent and drops the older refs", async () => {
    const cache = mkdtempSync(join(dir, "cache-"));
    git(cache, "init", "-q", "-b", "main");
    const shas: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      writeFileSync(join(cache, "f.txt"), `${i}\n`);
      git(cache, "add", "f.txt");
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `c${i}`], {
        cwd: cache,
        env: { ...process.env, GIT_COMMITTER_DATE: `2026-01-0${i + 1}T00:00:00Z` },
      });
      const sha = git(cache, "rev-parse", "HEAD");
      git(cache, "update-ref", `refs/runner/${sha}`, sha);
      shas.push(sha);
    }
    await pruneCache(cache, 2);
    const left = git(cache, "for-each-ref", "--format=%(refname)", "refs/runner").split("\n").sort();
    expect(left).toEqual([`refs/runner/${shas[2]}`, `refs/runner/${shas[3]}`].sort());
    // The ref just fetched (main's head, older than the merge commits held) is never dropped.
    await pruneCache(cache, 1, `refs/runner/${shas[2]}`);
    const spared = git(cache, "for-each-ref", "--format=%(refname)", "refs/runner").split("\n").sort();
    expect(spared).toEqual([`refs/runner/${shas[2]}`, `refs/runner/${shas[3]}`].sort());
  });
});
