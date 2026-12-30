import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentAdapter, type AgentEvent, defaultProjectPlacement, type Machine, type RunnerRunBegin, type RunnerRunEvent, type TurnContext, type TurnToolServer } from "@aftermath/contracts";
import { Effect, Option, Stream } from "effect";
import { afterAll, beforeAll, describe, expect } from "vite-plus/test";
import { LOST_HOLD_MS, type LostRun, type LostRunStore, makeRunnerRouter, type RunnerAssignment } from "./adapter.js";
import { makeRunPlacement, type RunContext } from "./placement.js";
import { RUNNER_TROUBLE_PREFIX } from "./trouble.js";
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

// A git child can still be writing in it as the suite ends (ENOTEMPTY): retry the removal.
afterAll(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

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
    rpc: () => Promise.reject(new Error("offline")),
    stream: () => () => undefined,
    tunnel: () => Promise.reject(new Error("offline")),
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
  agent: "claude",
  model: "default",
  systemPromptAppend: null,
  disallowedTools: [],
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
  // A card thread unsandboxed on its Mac is refused the same: a runner turn always runs sandboxed.
  const tree2 = cardWorktree("no-sandbox-off");
  const off = await Effect.runPromise(runOnRunner(deps("no-sandbox-off", tree2, link(h), []), { ...beginFor("run-nosbx-2", "no-sandbox-off"), sandboxed: false }));
  expect(off._tag === "refused" && off.reason).toBe("sandbox-unavailable");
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

// ---------------------------------------------------------------- the chat's side: the adapter and the board's placement

const baseAdapter = (): AgentAdapter =>
  ({
    info: { id: "claude" },
    startTurn: () => Stream.make({ type: "turn-completed" } as AgentEvent),
    interrupt: () => Effect.void,
  }) as unknown as AgentAdapter;

const assignment = (slug: string): RunnerAssignment => ({
  cardId: `card-${slug}`,
  briefing: null,
  machineId: "h1",
  machineName: "runner",
  column: "review",
  cardKey: "AFT-1",
  title: "Card",
  projectRoot: mac,
  slug,
  baseSha,
  repo: { name: "mac", rootCommits: [baseSha], originUrl: null },
});

test("a placed review turn runs through the runner adapter: live lines, the verdict tool run here, then turn-completed", async () => {
  const slug = "adapter-review";
  const tree = cardWorktree(slug);
  let seen: Pick<RunnerTurn, "agent" | "model" | "systemPromptAppend" | "disallowedTools" | "prompt"> | null = null;
  const h = host((t) =>
    Effect.gen(function* () {
      seen = { agent: t.agent, model: t.model, systemPromptAppend: t.systemPromptAppend, disallowedTools: t.disallowedTools, prompt: t.prompt };
      // A reviewer that edits the code anyway: its edit never comes back to the card's branch.
      writeFileSync(join(t.worktreePath, "sneaky.txt"), "reviewer edit\n");
      t.emit("text", "Looks good");
      const tool = t.tools.flatMap((s) => s.tools).find((x) => x.name === "board_submit_review");
      const answer = tool === undefined ? "no tool" : (yield* tool.call({ verdict: "approve" })).text;
      t.emit("text", answer);
      return { outcome: "completed" as const, message: null };
    }),
  );
  const peer = link(h);
  const router = makeRunnerRouter({ dataDir: join(base, "mac-data"), peer: () => peer(), pollMs: 5 });
  const verdicts: unknown[] = [];
  const servers: TurnToolServer[] = [
    {
      name: "aftermath-board",
      tools: [
        {
          name: "board_submit_review",
          description: "Submit the review",
          params: [{ name: "verdict", description: "approve or changes", required: true }],
          call: (input) => Effect.sync(() => (verdicts.push(input), { text: "Review recorded for this run", isError: false })),
        },
      ],
    },
  ];
  router.assign("thread-1", assignment(slug));
  expect(router.busy().get("h1")).toBe(1);
  const adapter = router.route("thread-1", baseAdapter());
  const ctx = {
    threadId: "thread-1",
    turnId: "turn-1",
    cwd: tree,
    model: "claude-opus",
    input: { text: "Review the card", attachments: [] },
    sandbox: {},
    turnToolServers: servers,
    systemPromptAppend: "You are the card's reviewer.",
    disallowedTools: ["Write", "Edit"],
  } as unknown as TurnContext;
  const events = await Effect.runPromise(Stream.runCollect(adapter.startTurn(ctx)));
  const types = [...events].map((e) => e.type);
  expect(types[0]).toBe("notice");
  expect(types[types.length - 1]).toBe("turn-completed");
  const text = [...events].flatMap((e) => (e.type === "text-delta" ? [e.text] : [])).join("");
  expect(text).toContain("Looks good");
  expect(text).toContain("Review recorded for this run");
  expect(verdicts).toEqual([{ verdict: "approve" }]);
  // The turn there got the card thread's agent and model, the board's instructions and the review's disallowed tools.
  expect(seen).toEqual({ agent: "claude", model: "claude-opus", systemPromptAppend: "You are the card's reviewer.", disallowedTools: ["Write", "Edit"], prompt: "Review the card" });
  expect(existsSync(join(tree, "sneaky.txt"))).toBe(false);
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
  // One turn per placement: the thread's next turn runs here.
  expect(router.assignedTo("thread-1")).toBeUndefined();
  expect(router.route("thread-1", baseAdapter()).startTurn).not.toBe(adapter.startTurn);
});

test("a lost runner ends the turn failed with the runner-trouble prefix (the board's harness error)", async () => {
  const slug = "adapter-lost";
  const tree = cardWorktree(slug);
  let online = true;
  const h = host(() =>
    Effect.gen(function* () {
      online = false;
      yield* Effect.sleep("10 millis");
      return { outcome: "completed" as const, message: null };
    }),
  );
  const router = makeRunnerRouter({ dataDir: join(base, "mac-data"), peer: link(h, () => online), pollMs: 5, lostAfterMs: 50 });
  router.assign("thread-2", { ...assignment(slug), column: "implement" });
  const ctx = { threadId: "thread-2", turnId: "turn-2", cwd: tree, model: "default", input: { text: "Do it", attachments: [] }, sandbox: null } as unknown as TurnContext;
  const events = [...(await Effect.runPromise(Stream.runCollect(router.route("thread-2", baseAdapter()).startTurn(ctx))))];
  const last = events[events.length - 1];
  expect(last?.type).toBe("turn-failed");
  if (last?.type === "turn-failed") {
    expect(last.message.startsWith(RUNNER_TROUBLE_PREFIX)).toBe(true);
    expect(last.message).toContain("work so far is kept");
  }
  expect(out(tree, "rev-parse", "HEAD")).toBe(baseSha);
});

test("a lost run's work is kept on the runner and taken back before the card's next run, once the runner is back", async () => {
  const slug = "adapter-recover";
  const tree = cardWorktree(slug);
  let online = true;
  const h = host((t) =>
    Effect.gen(function* () {
      writeFileSync(join(t.worktreePath, "done-there.txt"), "work from the lost run\n");
      git(t.worktreePath, "add", "done-there.txt");
      git(t.worktreePath, "commit", "-q", "-m", "lost run commit");
      online = false;
      yield* Effect.sleep("10 millis");
      return { outcome: "completed" as const, message: null };
    }),
  );
  const saved = new Map<string, LostRun>();
  const store: LostRunStore = {
    load: (id) => Effect.sync(() => saved.get(id) ?? null),
    save: (id, r) => Effect.sync(() => void saved.set(id, r)),
    clear: (id) => Effect.sync(() => void saved.delete(id)),
  };
  const notes: [string, string][] = [];
  const router = makeRunnerRouter({ dataDir: join(base, "mac-data"), peer: link(h, () => online), pollMs: 5, lostAfterMs: 50, lost: store, note: (c, l) => Effect.sync(() => void notes.push([c, l])) });
  const a = { ...assignment(slug), column: "implement" as const };
  router.assign("thread-3", a);
  const ctx = { threadId: "thread-3", turnId: "turn-3", cwd: tree, model: "default", input: { text: "Do it", attachments: [] }, sandbox: null } as unknown as TurnContext;
  const events = [...(await Effect.runPromise(Stream.runCollect(router.route("thread-3", baseAdapter()).startTurn(ctx))))];
  expect(events[events.length - 1]?.type).toBe("turn-failed");
  expect(saved.get(a.cardId)?.machineId).toBe("h1");
  // Still offline: the card's next run waits for that work (the board only reads the record; the
  // taking back runs in the background, and finds the runner offline).
  const held = await Effect.runPromise(router.held(a.cardId, new Set(["h1"])));
  expect(held._tag).toBe("held");
  expect(await router.recovering(a.cardId)).toMatchObject({ _tag: "held" });
  expect(saved.size).toBe(1);
  // The runner never sweeps work nobody took back.
  await Effect.runPromise(h.sweep());
  // Back online: the next start still waits, and its background recovery brings the work back.
  online = true;
  expect((await Effect.runPromise(router.held(a.cardId, new Set(["h1"]))))._tag).toBe("held");
  const back = await router.recovering(a.cardId);
  expect(back).toEqual({ _tag: "clear", line: "Took back this card's work from a lost run on runner." });
  expect(notes).toEqual([[a.cardId, "Took back this card's work from a lost run on runner."]]);
  expect(readFileSync(join(tree, "done-there.txt"), "utf8")).toBe("work from the lost run\n");
  expect(out(tree, "log", "-1", "--format=%s")).toBe("lost run commit");
  expect(saved.size).toBe(0);
  expect(await Effect.runPromise(router.held(a.cardId, new Set(["h1"])))).toEqual({ _tag: "clear", line: null });
});

test("a lost review leaves nothing to wait for: it is not recorded", async () => {
  const slug = "adapter-lost-review";
  const tree = cardWorktree(slug);
  let online = true;
  const h = host(() =>
    Effect.gen(function* () {
      online = false;
      yield* Effect.sleep("10 millis");
      return { outcome: "completed" as const, message: null };
    }),
  );
  const saved = new Map<string, LostRun>();
  const store: LostRunStore = {
    load: (id) => Effect.sync(() => saved.get(id) ?? null),
    save: (id, r) => Effect.sync(() => void saved.set(id, r)),
    clear: (id) => Effect.sync(() => void saved.delete(id)),
  };
  const router = makeRunnerRouter({ dataDir: join(base, "mac-data"), peer: link(h, () => online), pollMs: 5, lostAfterMs: 50, lost: store });
  router.assign("thread-4", assignment(slug));
  const ctx = { threadId: "thread-4", turnId: "turn-4", cwd: tree, model: "default", input: { text: "Review", attachments: [] }, sandbox: null } as unknown as TurnContext;
  const events = [...(await Effect.runPromise(Stream.runCollect(router.route("thread-4", baseAdapter()).startTurn(ctx))))];
  expect(events[events.length - 1]?.type).toBe("turn-failed");
  expect(saved.size).toBe(0);
});

test("a lost run's record has a way out: a day old, or its machine no longer paired, the card runs without it", async () => {
  const rec = (savedAt: number): LostRun => ({
    runId: "RUN-8",
    machineId: "h1",
    machineName: "linux-box",
    projectRoot: "/p",
    slug: "s",
    worktreePath: "/p/w",
    sent: { baseSha: "b", tipSha: "b", wipSha: null, hasBundle: false },
    readOnly: false,
    savedAt,
  });
  const saved = new Map<string, LostRun>();
  const store: LostRunStore = {
    load: (id) => Effect.sync(() => saved.get(id) ?? null),
    save: (id, r) => Effect.sync(() => void saved.set(id, r)),
    clear: (id) => Effect.sync(() => void saved.delete(id)),
  };
  const lines: string[] = [];
  const nowMs = 10 * LOST_HOLD_MS;
  const router = makeRunnerRouter({ dataDir: base, peer: () => Effect.succeed(null), lost: store, now: () => nowMs, note: (_c, l) => Effect.sync(() => void lines.push(l)) });
  saved.set("old", rec(nowMs - LOST_HOLD_MS - 1));
  expect(await Effect.runPromise(router.held("old", new Set(["h1"])))).toMatchObject({ _tag: "clear" });
  expect(saved.has("old")).toBe(false);
  expect(lines[0]).toContain("work stays there on branch aftermath/rr-run-8");
  saved.set("unpaired", rec(nowMs));
  expect(await Effect.runPromise(router.held("unpaired", new Set(["h2"])))).toMatchObject({ _tag: "clear" });
  expect(saved.has("unpaired")).toBe(false);
  expect(lines[1]).toContain("no longer one of this Mac's machines");
});

describe("the board's placement hook", () => {
  const machinesOf = (reachable: boolean): Machine[] =>
    [
      { id: "mac", kind: "this-mac", name: "This Mac", route: null, connected: true, capabilities: undefined },
      {
        id: "h1",
        kind: "host",
        name: "linux-box",
        route: reachable ? "lan" : null,
        connected: true,
        capabilities: { os: "linux", arch: "x64", osVersion: null, cpuModel: null, cores: 4, memTotal: 1, testSlots: { total: 2, free: 2 }, xcode: null, simulators: null, docker: null, display: false, node: "24", packageManagers: [], services: [], probedAt: "x" },
      },
    ] as unknown as Machine[];
  const ctx: RunContext = { projectRoot: "/p", projectName: "p", cardKey: "AFT-9", title: "T", description: "Make the export CSV", worktreeBranch: "aftermath/card-9", baseSha: "b", repo: { rootCommits: ["r"], originUrl: null } };
  const hookWith = (scope: "this-mac" | "any", reachable: boolean, router = makeRunnerRouter({ dataDir: base, peer: () => Effect.succeed(null) })) => ({
    router,
    hook: makeRunPlacement({
      placement: (projectId) => {
        const p = defaultProjectPlacement(projectId);
        return Effect.succeed({ ...p, implement: { ...p.implement, scope, os: scope === "any" ? ["linux" as const] : [] }, review: { ...p.review, scope } });
      },
      machines: Effect.succeed(machinesOf(reachable)),
      router,
      context: () => Effect.succeed(Option.some(ctx)),
    }),
  });

  test("the default runs here; tests always run here", async () => {
    const { hook } = hookWith("this-mac", true);
    expect(await Effect.runPromise(hook({ projectId: "p", cardId: "c", kind: "first", threadId: "t" }))).toEqual({ where: "local" });
    const any = hookWith("any", true);
    expect(await Effect.runPromise(any.hook({ projectId: "p", cardId: "c", kind: "test", threadId: "t" }))).toEqual({ where: "local" });
  });

  test("Implement on any Linux machine: a fix run is placed on the runner, and release undoes it", async () => {
    const { hook, router } = hookWith("any", true);
    const placed = await Effect.runPromise(hook({ projectId: "p", cardId: "c", kind: "fix", threadId: "t-fix" }));
    expect(placed.where).toBe("runner");
    expect(router.assignedTo("t-fix")).toMatchObject({ machineId: "h1", slug: "card-9", column: "implement", cardKey: "AFT-9" });
    // A fix's prompt is the findings: the card's task goes with it.
    expect(router.assignedTo("t-fix")?.briefing).toContain("Make the export CSV");
    if (placed.where === "runner") placed.release();
    expect(router.assignedTo("t-fix")).toBeUndefined();
  });

  test("runs that continue the card thread's conversation stay here", async () => {
    const { hook } = hookWith("any", true);
    for (const kind of ["continue", "resume", "reply"] as const) expect(await Effect.runPromise(hook({ projectId: "p", cardId: "c", kind, threadId: "t" }))).toEqual({ where: "local" });
  });

  test("a card whose work a lost runner still holds waits for it, whatever runs next", async () => {
    const held: LostRunStore = {
      load: () => Effect.succeed({ runId: "RUN-7", machineId: "h1", machineName: "linux-box", projectRoot: "/p", slug: "card-9", worktreePath: "/p/w", sent: { baseSha: "b", tipSha: "b", wipSha: null, hasBundle: false }, readOnly: false, savedAt: Date.now() }),
      save: () => Effect.void,
      clear: () => Effect.void,
    };
    const { hook } = hookWith("this-mac", true, makeRunnerRouter({ dataDir: base, peer: () => Effect.succeed(null), lost: held }));
    const placed = await Effect.runPromise(hook({ projectId: "p", cardId: "c", kind: "resume", threadId: "t" }));
    expect(placed.where).toBe("wait");
    if (placed.where === "wait") expect(placed.text).toContain("linux-box holds this card's work");
  });

  test("no Linux machine connected: the run waits, saying why", async () => {
    const { hook } = hookWith("any", false);
    const placed = await Effect.runPromise(hook({ projectId: "p", cardId: "c", kind: "first", threadId: "t" }));
    expect(placed.where).toBe("wait");
    if (placed.where === "wait") expect(placed.text).toContain("No machine can run the Implement column now");
  });
});
