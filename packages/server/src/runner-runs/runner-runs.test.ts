import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunnerRunBegin, RunnerRunEvent } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { afterAll, beforeAll, expect } from "vite-plus/test";
import { applyBundle, captureWorktree } from "../git/move.js";
import { gitTest as test } from "../test-support/git-test.js";
import type { PeerHttp } from "../thread-move/client.js";
import { type RunnerRunDeps, runOnRunner } from "./client.js";
import { dropRunWorktree, returnToWorktree } from "./git.js";
import { makeRunnerHost, type RunnerHost, type RunnerHostDeps, type RunnerTurn } from "./host.js";

/*
 * AFT-630: a card's run on a runner, end to end on real repositories: "mac" holds the card's
 * worktree, "runner" is a second checkout of the same repository. The link between them is
 * in memory (the routes called directly), so it can be dropped at will.
 */

let base = "";
let mac = "";
let runner = "";
let baseSha = "";
let n = 0;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "ignore" });
const out = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd }).toString().trim();

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-runner-runs-")));
  mac = join(base, "mac");
  mkdirSync(mac);
  git(mac, "init", "-q", "-b", "main");
  writeFileSync(join(mac, "a.txt"), "a\n");
  writeFileSync(join(mac, ".gitignore"), "ignored.log\n");
  git(mac, "add", ".");
  git(mac, "commit", "-q", "-m", "init");
  baseSha = out(mac, "rev-parse", "HEAD");
  writeFileSync(join(mac, ".git", "info", "exclude"), "/.aftermath/\n");
  runner = join(base, "runner");
  execFileSync("git", ["clone", "-q", "--no-hardlinks", mac, runner], { stdio: "ignore" });
  runner = realpathSync(runner);
  writeFileSync(join(runner, ".git", "info", "exclude"), "/.aftermath/\n");
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

const cardWorktree = (slug: string) => {
  git(mac, "worktree", "add", "-q", `.aftermath/worktrees/${slug}`, "-b", `aftermath/${slug}`, baseSha);
  return join(mac, ".aftermath", "worktrees", slug);
};

const staging = () => {
  n += 1;
  const dir = join(base, "staging", `s-${n}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** The runner's side, on the second checkout; `turn` is what its agent does. */
const host = (turn: (t: RunnerTurn) => Effect.Effect<{ outcome: "completed" | "failed" | "interrupted"; message: string | null }>, over: Partial<RunnerHostDeps> = {}) =>
  makeRunnerHost({
    dataDir: join(base, "runner-data"),
    findCheckout: () => Effect.succeed(Option.some({ root: runner, projectId: "p-runner" })),
    hasAccount: () => Effect.succeed(true),
    sandboxWorks: () => true,
    maxRuns: () => 2,
    hasCommit: (root, sha) => Effect.sync(() => {
      try {
        execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root, stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    }),
    apply: (p) => applyBundle({ root: p.root, slug: p.slug, baseSha: p.branch.baseSha, tipSha: p.branch.tipSha, wipSha: p.branch.wipSha, bundleFile: p.bundleFile }),
    capture: (p) => captureWorktree({ root: p.root, worktreePath: p.worktreePath, slug: p.slug, storedBaseSha: p.baseSha, staging: p.staging, moveId: p.runId }),
    removeWorktree: dropRunWorktree,
    runTurn: turn,
    ...over,
  });

/** The link to `h`, in memory; `online()` false: offline (as a dropped Noise link). */
const link = (h: RunnerHost, online: () => boolean = () => true): (() => Effect.Effect<PeerHttp | null>) => {
  const route = (method: string, path: string, body: unknown) => {
    const [p, q] = path.split("?");
    const parts = (p ?? "").split("/").filter((s) => s !== "");
    const id = parts[1] ?? "";
    const sub = parts[2];
    if (method === "POST" && id === "begin") return h.begin(body);
    if (method === "POST" && sub === "start") return h.start(id);
    if (method === "POST" && sub === "done") return h.done(id);
    if (method === "POST" && sub === "cancel") return h.cancel(id);
    if (method === "POST" && sub === "tool") return h.toolAnswer(id, parts[3] ?? "", body);
    if (method === "GET" && sub === undefined) return h.status(id, Number(new URLSearchParams(q ?? "").get("after") ?? 0));
    return Effect.succeed({ status: 404 } as { status: number; body?: unknown });
  };
  const peer: PeerHttp = {
    name: "runner",
    hostId: "h1",
    json: async (method, path, body) => {
      if (!online()) throw new Error("offline");
      const a = await Effect.runPromise(route(method, path, body));
      return { status: a.status, body: a.body ?? null };
    },
    upload: async (path, file) => {
      if (!online()) throw new Error("offline");
      const id = path.split("/")[2] ?? "";
      const a = await Effect.runPromise(h.putBundle(id, createReadStream(file)));
      return { status: a.status, body: a.body ?? null };
    },
    download: async (path, sink) => {
      if (!online()) throw new Error("offline");
      const a = await Effect.runPromise(h.result(path.split("/")[2] ?? ""));
      if (a.file === undefined) return a.status;
      await sink(createReadStream(a.file) as unknown as IncomingMessage);
      return 200;
    },
    release: () => {},
  };
  return () => Effect.succeed(online() ? peer : null);
};

const beginFor = (runId: string, slug: string, column: "implement" | "review" = "implement"): Omit<RunnerRunBegin, "branch"> => ({
  runId,
  column,
  cardKey: "AFT-1",
  title: "Card",
  repo: { name: "mac", rootCommits: [baseSha], originUrl: null },
  slug,
  prompt: "Do the card",
  sandboxed: true,
  tools: [{ server: "aftermath-board", name: "board_submit_review", description: "Submit the review", params: [{ name: "verdict", description: "approve or changes", required: true }] }],
});

const deps = (
  slug: string,
  tree: string,
  peer: () => Effect.Effect<PeerHttp | null>,
  events: RunnerRunEvent[],
  over: { lostAfterMs?: number; callTool?: RunnerRunDeps["callTool"] } = {},
): RunnerRunDeps => ({
  callTool: () => Effect.succeed({ text: "ok", isError: false }),
  machineName: "runner",
  peer,
  capture: (s: string) => captureWorktree({ root: mac, worktreePath: tree, slug, storedBaseSha: baseSha, staging: s, moveId: `c-${slug}` }),
  returnBack: (p) =>
    returnToWorktree({ root: mac, worktreePath: tree, slug, runId: `r-${slug}`, ...p }),
  onEvents: (e) => Effect.sync(() => void events.push(...e)),
  staging: staging(),
  pollMs: 5,
  ...over,
});

/** The runner's agent: commits a file, leaves one uncommitted, says so. */
const implementTurn = (t: RunnerTurn) =>
  Effect.gen(function* () {
    t.emit("text", "working on it");
    writeFileSync(join(t.worktreePath, "feature.txt"), "from the runner\n");
    git(t.worktreePath, "add", "feature.txt");
    git(t.worktreePath, "commit", "-q", "-m", "runner commit");
    writeFileSync(join(t.worktreePath, "notes.txt"), "uncommitted on the runner\n");
    t.emit("tool", "Bash git commit");
    yield* Effect.sleep("20 millis");
    return { outcome: "completed" as const, message: null };
  });

test("an implement run completes on the runner: its commits and uncommitted work come back to the card's branch", async () => {
  const slug = "impl-a";
  const tree = cardWorktree(slug);
  writeFileSync(join(tree, "wip.txt"), "uncommitted here before the run\n");
  const h = host(implementTurn);
  const events: RunnerRunEvent[] = [];
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h), events), beginFor("run-impl-a1", slug)));
  expect(result).toEqual({ _tag: "ended", outcome: "completed", message: null, changed: true });
  // The commit is on the card's branch here, the uncommitted work as it was left on the runner.
  expect(out(tree, "log", "-1", "--format=%s")).toBe("runner commit");
  expect(out(mac, "rev-parse", `aftermath/${slug}`)).toBe(out(tree, "rev-parse", "HEAD"));
  expect(readFileSync(join(tree, "feature.txt"), "utf8")).toBe("from the runner\n");
  expect(readFileSync(join(tree, "notes.txt"), "utf8")).toBe("uncommitted on the runner\n");
  // What was uncommitted here went there and came back (the runner's agent committed only its file).
  expect(readFileSync(join(tree, "wip.txt"), "utf8")).toBe("uncommitted here before the run\n");
  expect(events.map((e) => e.text)).toEqual(["working on it", "Bash git commit"]);
  // Taken back: the runner dropped its worktree and branch.
  expect(h.runningCount()).toBe(0);
  expect(out(runner, "branch", "--list", "aftermath/rr-*")).toBe("");
});

test("a review run completes on the runner and changes nothing here when it commits nothing", async () => {
  const slug = "review-a";
  const tree = cardWorktree(slug);
  writeFileSync(join(tree, "x.txt"), "x\n");
  git(tree, "add", "x.txt");
  git(tree, "commit", "-q", "-m", "implemented");
  const tip = out(tree, "rev-parse", "HEAD");
  let seen = "";
  let toolAnswer = "";
  const h = host((t) =>
    Effect.gen(function* () {
      seen = readFileSync(join(t.worktreePath, "x.txt"), "utf8");
      t.emit("text", "Verdict: approve");
      // The board tool runs on the Mac, for the card's run there.
      const tool = t.tools.find((s) => s.name === "aftermath-board")?.tools.find((x) => x.name === "board_submit_review");
      if (tool === undefined) return { outcome: "failed" as const, message: "no tool" };
      toolAnswer = (yield* tool.call({ verdict: "approve" })).text;
      return { outcome: "completed" as const, message: null };
    }),
  );
  const events: RunnerRunEvent[] = [];
  const calls: unknown[] = [];
  const callTool: RunnerRunDeps["callTool"] = (server, name, input) =>
    Effect.sync(() => {
      calls.push({ server, name, input });
      return { text: "Review recorded", isError: false };
    });
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h), events, { callTool }), beginFor("run-review-a1", slug, "review")));
  expect(result).toEqual({ _tag: "ended", outcome: "completed", message: null, changed: false });
  expect(seen).toBe("x\n");
  expect(calls).toEqual([{ server: "aftermath-board", name: "board_submit_review", input: { verdict: "approve" } }]);
  expect(toolAnswer).toBe("Review recorded");
  expect(out(tree, "rev-parse", "HEAD")).toBe(tip);
  expect(events.map((e) => e.text)).toEqual(["Verdict: approve"]);
});

test("a runner with no signed-in account refuses; nothing is copied and the card's worktree is untouched", async () => {
  const slug = "no-account";
  const tree = cardWorktree(slug);
  const h = host(implementTurn, { hasAccount: () => Effect.succeed(false) });
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h), []), beginFor("run-noacct-1", slug)));
  expect(result._tag).toBe("refused");
  if (result._tag === "refused") {
    expect(result.reason).toBe("no-account");
    expect(result.text).toContain("Sign in there");
  }
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
});

test("a Linux runner whose sandbox cannot run refuses a sandboxed run", async () => {
  const slug = "no-sandbox";
  const tree = cardWorktree(slug);
  const h = host(implementTurn, { sandboxWorks: () => false });
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h), []), beginFor("run-nosbx-1", slug)));
  expect(result._tag === "refused" && result.reason).toBe("sandbox-unavailable");
});

test("a runner lost mid-run: a lost outcome, the card's worktree kept as it was, the runner keeping the work for later", async () => {
  const slug = "lost-a";
  const tree = cardWorktree(slug);
  writeFileSync(join(tree, "wip.txt"), "mine\n");
  let online = true;
  const h = host((t) =>
    Effect.gen(function* () {
      writeFileSync(join(t.worktreePath, "half.txt"), "half done\n");
      online = false; // the link drops while the turn runs
      yield* Effect.sleep("10 millis");
      return { outcome: "completed" as const, message: null };
    }),
  );
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h, () => online), [], { lostAfterMs: 60 }), beginFor("run-lost-a1", slug)));
  expect(result._tag).toBe("lost");
  // Here: exactly as sent.
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
  expect(readFileSync(join(tree, "wip.txt"), "utf8")).toBe("mine\n");
  expect(existsSync(join(tree, "half.txt"))).toBe(false);
  // There: the run ended and its work is captured, ready to be fetched once the link is back.
  const stateOf = async () => ((await Effect.runPromise(h.status("run-lost-a1", 0))).body as { state: string }).state;
  for (let i = 0; i < 200 && (await stateOf()) !== "ended"; i += 1) await new Promise((r) => setTimeout(r, 25));
  expect(await stateOf()).toBe("ended");
  expect((await Effect.runPromise(h.result("run-lost-a1"))).file).toBeDefined();
});

test("a branch that changed here during the run is not overwritten", async () => {
  const slug = "conflict-a";
  const tree = cardWorktree(slug);
  const h = host((t) =>
    Effect.sync(() => {
      writeFileSync(join(t.worktreePath, "r.txt"), "runner\n");
      // Meanwhile someone edits the card's worktree here.
      writeFileSync(join(tree, "local.txt"), "local edit\n");
      return { outcome: "completed" as const, message: null };
    }),
  );
  const result = await Effect.runPromise(runOnRunner(deps(slug, tree, link(h), []), beginFor("run-conflict-1", slug)));
  expect(result._tag).toBe("return-failed");
  expect(readFileSync(join(tree, "local.txt"), "utf8")).toBe("local edit\n");
  expect(existsSync(join(tree, "r.txt"))).toBe(false);
});
