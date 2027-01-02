import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bot, BOT_TOOLS, type BotCause } from "@aftermath/contracts";
import { Effect, Layer, Option, PubSub, type Scope, Stream } from "effect";
import { afterEach, expect } from "vite-plus/test";
import { makeAutomations } from "../automations/service.js";
import { makeSealer } from "../auth/sealed.js";
import type { ThreadActivity } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Events from "../db/events.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { GhResult } from "../git/gh.js";
import { makeScheduler, type SchedulerShape } from "../scheduled/scheduler.js";
import { type BotsDeps, makeBots } from "./service.js";

/* What the bots' tests run in. */

const dirs: string[] = [];
let worlds = 0;
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
export const LOOK = { shape: "moon", hue: 205 } as const;
interface Sent {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly prompt: string;
  readonly cause: BotCause | null;
  /** In the session it has. */
  readonly goesOn: boolean;
}
export const row = (number: number) => ({ number, title: `Issue ${number}`, url: `https://github.com/acme/web/issues/${number}`, body: "Blank page.", login: "lena", role: "NONE", at: "2027-01-01T00:00:00Z" });

/** The real scheduler, automations and bots over a real database; GitHub and the turns are fakes. */
export const world = Effect.gen(function* () {
  const dir = mkdtempSync(join(tmpdir(), "bots-"));
  dirs.push(dir);
  const db = yield* Layer.build(dbLayer(dir));
  const withDb = Effect.provideContext(db);
  const project = yield* Projects.insertOrGet({ name: "web", path: dir }).pipe(withDb);
  const clock = { now: 1_800_000_000_000 };
  const github = { connected: true, issues: [] as ReturnType<typeof row>[], did: [] as string[] };
  const gh = (_cwd: string, args: readonly string[]) =>
    Effect.sync((): GhResult => {
      if (!github.connected) return { ok: false, failure: "exit", stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login", exitCode: 4 };
      const line = args.join(" ");
      const ok = (v: unknown): GhResult => ({ ok: true, stdout: typeof v === "string" ? v : JSON.stringify(v), exitCode: 0 });
      if (line.includes("/issues?") || line.startsWith("issue list")) return ok(github.issues);
      if (line.startsWith("pr list")) return ok([{ number: 9, title: "Faster cart", isDraft: false, author: { login: "lena" }, statusCheckRollup: [{ name: "test", conclusion: "FAILURE" }, { context: "lint", state: "SUCCESS" }], reviewDecision: "REVIEW_REQUIRED" }]);
      if (line.startsWith("pr diff")) return ok("+const total = 0;");
      if (line.startsWith("pr view")) return ok({ number: 9, title: "Faster cart", isDraft: true, author: { login: "lena" }, statusCheckRollup: [], reviewDecision: "", state: "OPEN", body: "Why.", comments: [{ author: { login: "sam" }, body: "Nice." }], reviews: [] });
      if (line.startsWith("issue view")) return ok({ number: Number(args[2]), title: `Issue ${args[2]}`, body: "Blank page.", state: "OPEN", author: { login: "lena" }, labels: [], comments: [] });
      if (line.startsWith("issue ")) {
        github.did.push(line);
        return ok("");
      }
      return ok(line.startsWith("api user") ? "ada" : []);
    });
  const activity = yield* PubSub.unbounded<ThreadActivity>();
  const sent: Sent[] = [];
  const busy = new Set<string>();
  /** The account's limit: `hit`: a failed turn reached it; `on`: it is not over yet. */
  const limit = { hit: false, on: false };
  const opened: { title: string; bot?: { readonly threadId: string } | undefined; id: string }[] = [];
  let n = 0;
  const at = ++worlds;
  const insert = (p: any) => Threads.insert({ id: `thread-${at}-${++n}`, projectId: p.projectId, title: p.title, agent: p.agent, model: p.model, permissionMode: p.permissionMode, accountId: "claude-default" }).pipe(withDb);
  const send = (threadId: string, text: string, prompt: string, cause: BotCause | null, goesOn = false) =>
    Effect.suspend(() => {
      if (busy.has(threadId)) return Effect.fail({ _tag: "ThreadBusy" } as never);
      const turnId = `turn-${at}-${++n}`;
      busy.add(threadId);
      sent.push({ threadId, turnId, text, prompt, cause, goesOn });
      return Events.append(threadId, turnId, { type: "user-message", text, attachments: [], ...(cause === null ? {} : { cause }) } as never).pipe(withDb, Effect.as({ turnId }));
    });
  /** The account's server, for Slack: what came in, and what was posted there. */
  const slack = { on: false, calls: [] as { id: number; hook: string; body: string; at: number }[], posts: [] as unknown[] };
  let scheduler!: SchedulerShape;
  const automations = yield* makeAutomations({
    db,
    now: () => clock.now,
    everyMs: 0,
    run: Effect.suspend(() => scheduler.tick),
    changed: (id) => Effect.suspend(() => scheduler.changed(id)),
    log: () => Effect.void,
    gh,
    request: (method, path, body) =>
      Effect.sync(() => {
        if (!slack.on) return undefined;
        if (path === "/pull") return { status: 200, body: { calls: slack.calls.splice(0), paused: [], gone: [], slack: true } };
        if (path.endsWith("/reply")) slack.posts.push(body);
        return { status: 200, body: method === "POST" && path === "" ? { id: "hook-1" } : { ok: true } };
      }),
  });
  scheduler = yield* makeScheduler({
    db,
    now: () => clock.now,
    tickMs: 3_600_000,
    chat: { modelsOf: () => ["default"], createThread: insert, send: () => Effect.die("an automation"), turnEnds: Stream.fromPubSub(activity).pipe(Stream.filter((a) => a.type === "turn-ended")) },
    board: {},
    mainE2e: {},
    report: {},
    engine: { acquireSlot: () => Effect.succeed(true), releaseSlot: () => Effect.void, dispatchHeld: () => false, testRunsQueued: () => 0, accountBlockOf: () => (limit.on ? { kind: "rate-limit", untilMs: 0 } : null), classifyFailure: () => Effect.sync(() => (limit.hit ? "rate-limit" : "other")), changes: Stream.empty },
    loop: { busy: (id: string) => busy.has(id), send: () => Effect.die("a loop"), chatLine: () => Effect.void, notify: () => Effect.void },
    resolveAccount: () => Effect.succeed("claude-default"),
    log: () => Effect.void,
    events: automations,
  } as never);
  const asked: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const answer = { next: (): Response => Response.json({ ok: true }) };
  const deps: BotsDeps = {
    db,
    now: () => clock.now,
    gh,
    scheduler,
    answerSlack: automations.answerSlack,
    sources: (id) => automations.sources(id).pipe(Effect.map((s) => (github.connected ? { ...s, repo: "acme/web", repoProblem: null } : { ...s, repo: null, repoProblem: "github" as const }))),
    resolveAccount: () => Effect.succeed("claude-default"),
    blocked: () => limit.on,
    limited: () => Effect.sync(() => limit.hit),
    log: () => Effect.void,
    sealer: makeSealer(Buffer.alloc(32, 7)),
    fetch: ((url: URL, init: RequestInit) => {
      asked.push({ url: url.href, method: init.method!, headers: Object.fromEntries((new Headers(init.headers) as unknown as Map<string, string>).entries()), body: init.body });
      return Promise.resolve(answer.next());
    }) as never,
    openWork: (p) => insert(p).pipe(Effect.tap((t) => Effect.sync(() => opened.push({ title: p.title, bot: p.bot, id: t.id })))) as never,
    chat: {
      createThreadInternal: insert,
      sendBot: (threadId: string, text: string, b: { prompt: string; cause: BotCause | null; goesOn?: boolean }) => send(threadId, text, b.prompt, b.cause, b.goesOn),
      sendScheduled: (threadId: string, text: string) => send(threadId, text, text, null),
      renameThread: () => Effect.void,
      workspaceChanged: Effect.void,
      deleteThread: (id: string) => Threads.remove(id).pipe(withDb),
      interruptTurn: () => Effect.succeed(true),
      activity: Stream.fromPubSub(activity),
    } as never,
  };
  /** An edited, queued or plain message: the bots hear of its turn only as it starts. */
  const say = (threadId: string, text: string) => send(threadId, text, text, null, true);
  const bots = yield* makeBots(deps);
  yield* scheduler.start;
  yield* bots.listen;
  yield* Effect.sleep(20);

  const read = (id: string) => Stream.runHead(bots.watch).pipe(Effect.map((o) => Option.getOrThrow(o).find((b) => b.id === id)!));
  const until = (id: string, ok: (b: Bot) => boolean) =>
    Effect.gen(function* () {
      for (let i = 0; i < 200; i++) {
        const bot = yield* read(id);
        if (ok(bot)) return bot;
        yield* Effect.sleep(5);
      }
      return yield* Effect.die(new Error(`never: ${JSON.stringify(yield* read(id))}`));
    });
  const waitFor = (ok: () => boolean) =>
    Effect.gen(function* () {
      for (let i = 0; i < 200 && !ok(); i++) yield* Effect.sleep(5);
      expect(ok()).toBe(true);
    });
  /** The thread's running turn says `said` and ends. */
  const end = (threadId: string, said = "", outcome: "completed" | "failed" = "completed") =>
    Effect.gen(function* () {
      const turn = sent.findLast((s) => s.threadId === threadId)!;
      if (said !== "") {
        yield* Events.append(threadId, turn.turnId, { type: "text-delta", partId: "p", text: said } as never).pipe(withDb);
      }
      busy.delete(threadId);
      yield* PubSub.publish(activity, { type: "turn-ended", threadId, turnId: turn.turnId, outcome, origin: "owner", at: clock.now } as ThreadActivity);
      yield* PubSub.publish(activity, { type: "thread-idle", threadId });
    });
  /** Calls a tool of the running turn, as the agent would. */
  const call = (threadId: string, tool: string, input: Record<string, unknown> = {}) =>
    Effect.gen(function* () {
      yield* bots.rules(threadId, null);
      const [server] = bots.turnTools({ threadId, caller: "local" } as never);
      const found = server?.tools.find((t) => t.name === tool);
      return found === undefined ? null : yield* found.call(input);
    });
  const PLAN = { job: "Sort new issues", role: "Bug triage", personality: "Calm.", on_new_issue: "true" };
  /** Named, with its look, and asking for its job. */
  const meet = (name = "Otto") =>
    Effect.gen(function* () {
      const bot = yield* bots.create({ projectId: project.id, agent: "claude", model: "default", timezone: "UTC" });
      yield* bots.name(bot.id, name);
      return yield* bots.setLook(bot.id, LOOK, true);
    });
  /** Told its job, which it settles at once. */
  const create = (name = "Otto", plan: Record<string, unknown> = PLAN) =>
    Effect.gen(function* () {
      const bot = yield* meet(name);
      yield* bots.tell(bot.id, "Do it");
      yield* call(bot.threadId, BOT_TOOLS.plan, { ...PLAN, on_new_issue: undefined, ...plan });
      yield* end(bot.threadId, "Got it.");
      return yield* until(bot.id, (b) => b.setup.step === "tried" || b.setup.step === "connect");
    });
  /** All the way to work. */
  const ready = (name: string, plan?: Record<string, unknown>) =>
    Effect.gen(function* () {
      const bot = yield* create(name, plan);
      const on = yield* bots.start(bot.id);
      return on.setup.step === "hello" ? yield* bots.backlog(bot.id, false) : on;
    });
  const look = Effect.sync(() => void (clock.now += 1000)).pipe(Effect.andThen(automations.look));
  return { deps, slack, activity, limit, insert, asked, answer, clock, github, sent, busy, opened, automations, scheduler, bots, project, db, read, until, waitFor, end, say, call, meet, create, ready, look };
});
export type World = Effect.Success<typeof world>;
export const run = (test: (w: World) => Effect.Effect<void, unknown, Scope.Scope>) => Effect.runPromise(Effect.scoped(world.pipe(Effect.flatMap(test))) as Effect.Effect<void>);
