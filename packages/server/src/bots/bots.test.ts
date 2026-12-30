import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Bot, BOT_MEMORY_MAX, BOT_TOOLS, type BotCause, botItemsOf, botNameIdeas, botTool } from "@aftermath/contracts";
import { Effect, Layer, Option, PubSub, type Scope, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { makeAutomations } from "../automations/service.js";
import { makeSealer } from "../auth/sealed.js";
import { BOT_WRITE_DENY, decide } from "../chat/approval-gate.js";
import type { ThreadActivity } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { GhResult } from "../git/gh.js";
import { makeScheduler, type SchedulerShape } from "../scheduled/scheduler.js";
import { wishesFrom } from "./prompt.js";
import { makeBots } from "./service.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const LOOK = { shape: "moon", hue: 205 } as const;
interface Sent {
  readonly threadId: string;
  readonly turnId: string;
  readonly text: string;
  readonly prompt: string;
  readonly cause: BotCause | null;
}
const row = (number: number) => ({ number, title: `Issue ${number}`, url: `https://github.com/acme/web/issues/${number}`, body: "Blank page.", login: "lena", role: "NONE", at: "2027-01-01T00:00:00Z" });

/** The real scheduler, automations and bots over a real database; GitHub and the turns are fakes. */
const world = Effect.gen(function* () {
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
  const opened: { title: string; bot?: { readonly threadId: string } | undefined; id: string }[] = [];
  let n = 0;
  const insert = (p: any) => Threads.insert({ id: `thread-${++n}`, projectId: p.projectId, title: p.title, agent: p.agent, model: p.model, permissionMode: p.permissionMode, accountId: "claude-default" }).pipe(withDb);
  const send = (threadId: string, text: string, prompt: string, cause: BotCause | null) =>
    Effect.suspend(() => {
      if (busy.has(threadId)) return Effect.fail({ _tag: "ThreadBusy" } as never);
      const turnId = `turn-${++n}`;
      busy.add(threadId);
      sent.push({ threadId, turnId, text, prompt, cause });
      return Effect.succeed({ turnId });
    });
  let scheduler!: SchedulerShape;
  const automations = yield* makeAutomations({
    db,
    now: () => clock.now,
    everyMs: 0,
    run: Effect.suspend(() => scheduler.tick),
    changed: (id) => Effect.suspend(() => scheduler.changed(id)),
    log: () => Effect.void,
    gh,
    request: () => Effect.succeed(undefined),
  });
  scheduler = yield* makeScheduler({
    db,
    now: () => clock.now,
    tickMs: 3_600_000,
    chat: { modelsOf: () => ["default"], createThread: insert, send: () => Effect.die("an automation"), turnEnds: Stream.fromPubSub(activity).pipe(Stream.filter((a) => a.type === "turn-ended")) },
    board: {},
    mainE2e: {},
    report: {},
    engine: { acquireSlot: () => Effect.succeed(true), releaseSlot: () => Effect.void, dispatchHeld: () => false, testRunsQueued: () => 0, accountBlockOf: () => null, classifyFailure: () => Effect.succeed("other"), changes: Stream.empty },
    loop: { busy: (id: string) => busy.has(id), send: () => Effect.die("a loop"), chatLine: () => Effect.void, notify: () => Effect.void },
    resolveAccount: () => Effect.succeed("claude-default"),
    log: () => Effect.void,
    events: automations,
  } as never);
  const asked: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const answer = { next: (): Response => Response.json({ ok: true }) };
  const bots = yield* makeBots({
    db,
    now: () => clock.now,
    gh,
    scheduler,
    sources: (id) => automations.sources(id).pipe(Effect.map((s) => (github.connected ? { ...s, repo: "acme/web", repoProblem: null } : { ...s, repo: null, repoProblem: "github" as const }))),
    resolveAccount: () => Effect.succeed("claude-default"),
    log: () => Effect.void,
    sealer: makeSealer(Buffer.alloc(32, 7)),
    fetch: ((url: URL, init: RequestInit) => {
      asked.push({ url: url.href, method: init.method!, headers: Object.fromEntries((new Headers(init.headers) as unknown as Map<string, string>).entries()), body: init.body });
      return Promise.resolve(answer.next());
    }) as never,
    openWork: (p) => insert(p).pipe(Effect.tap((t) => Effect.sync(() => opened.push({ title: p.title, bot: p.bot, id: t.id })))) as never,
    chat: {
      createThreadInternal: insert,
      sendBot: (threadId: string, text: string, b: { prompt: string; cause: BotCause | null }) => send(threadId, text, b.prompt, b.cause),
      sendScheduled: (threadId: string, text: string) => send(threadId, text, text, null),
      renameThread: () => Effect.void,
      workspaceChanged: Effect.void,
      deleteThread: (id: string) => Threads.remove(id).pipe(withDb),
      interruptTurn: () => Effect.succeed(true),
      activity: Stream.fromPubSub(activity),
    } as never,
  });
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
  const sql = yield* SqlClient.SqlClient.pipe(withDb);
  /** The thread's running turn says `said` and ends. */
  const end = (threadId: string, said = "", outcome: "completed" | "failed" = "completed") =>
    Effect.gen(function* () {
      const turn = sent.findLast((s) => s.threadId === threadId)!;
      if (said !== "") {
        yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (${threadId}, ${++n}, ${turn.turnId}, 'text-delta', ${JSON.stringify({ type: "text-delta", partId: "p", text: said })}, '2027-01-01T00:00:00Z')`;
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
  const PLAN = { role: "Bug triage", personality: "Calm.", on_new_issue: "true" };
  const create = (job = "Sort new issues", plan: Record<string, unknown> = PLAN) =>
    Effect.gen(function* () {
      const bot = yield* bots.create({ projectId: project.id, job, agent: "claude", model: "default", timezone: "UTC" });
      yield* call(bot.threadId, BOT_TOOLS.plan, plan);
      yield* end(bot.threadId, "Got it.");
      return yield* until(bot.id, (b) => b.setup.step === "name");
    });
  /** All the way to work. */
  const ready = (name: string, plan?: Record<string, unknown>) =>
    Effect.gen(function* () {
      const bot = yield* create("Do it", plan);
      yield* bots.name(bot.id, name);
      yield* bots.setLook(bot.id, LOOK, true);
      yield* end(bot.threadId, "This is what I would do.");
      yield* until(bot.id, (b) => b.setup.step === "tried");
      const on = yield* bots.start(bot.id);
      return on.setup.step === "hello" ? yield* bots.backlog(bot.id, false) : on;
    });
  const look = Effect.sync(() => void (clock.now += 1000)).pipe(Effect.andThen(automations.look));
  return { asked, answer, clock, github, sent, busy, opened, automations, scheduler, bots, project, db, read, until, waitFor, end, call, create, ready, look };
});
type World = Effect.Success<typeof world>;
const run = (test: (w: World) => Effect.Effect<void, unknown, Scope.Scope>) => Effect.runPromise(Effect.scoped(world.pipe(Effect.flatMap(test))) as Effect.Effect<void>);
const reasonOf = <A>(e: Effect.Effect<A, { readonly reason: string }>) => e.pipe(Effect.flip, Effect.map((f) => f.reason));

describe("set-up", () => {
  it("goes from the job to a bot that is on, in its own conversation", () =>
    run((w) =>
      Effect.gen(function* () {
        w.github.issues = [row(4), row(3), row(2), row(1)];
        const named = yield* w.create("Sort new issues");
        expect(w.sent[0]).toMatchObject({ text: "Sort new issues", cause: null });
        expect(named).toMatchObject({ role: "Bug triage", personality: "Calm.", on: false, setup: { wishes: [{ kind: "issue" }] } });
        expect((yield* w.bots.name(named.id, " Otto ")).setup.step).toBe("look");
        const trying = yield* w.bots.setLook(named.id, LOOK, true);
        expect(trying).toMatchObject({ name: "Otto", look: LOOK, setup: { step: "trying" } });
        expect(w.sent.at(-1)!.cause).toEqual({ kind: "try", title: "A try on the last 3 issues" });
        expect(w.sent.at(-1)!.prompt).not.toContain("Issue #1\n");

        // A try shows, and changes nothing.
        yield* w.call(named.threadId, BOT_TOOLS.show, { items: JSON.stringify([{ title: "Paid twice", kind: "bug", number: 4, level: "High" }]) });
        expect(yield* w.call(named.threadId, BOT_TOOLS.close, { number: 4 })).toMatchObject({ isError: true });
        expect(w.github.did).toEqual([]);
        yield* w.end(named.threadId, "This is what I would do.");
        const tried = yield* w.until(named.id, (b) => b.setup.step === "tried");
        expect(tried.setup.tried).toMatchObject({ text: "This is what I would do.", items: [{ number: 4, kind: "bug", level: "High" }] });

        const on = yield* w.bots.start(named.id);
        expect(on).toMatchObject({ on: true, setup: { step: "hello", backlog: 4 }, starts: [{ words: "A new issue comes in", event: { repo: "acme/web", askFirst: false } }] });
        yield* w.bots.backlog(on.id, true);
        expect(w.sent.at(-1)).toMatchObject({ text: "4 open issues", cause: { kind: "backlog" } });
        // It is a bot's, not an automation.
        expect(yield* w.scheduler.list(w.project.id)).toEqual([]);
      }),
    ));

  it("waits for GitHub, and goes on once it is there", () =>
    run((w) =>
      Effect.gen(function* () {
        w.github.connected = false;
        const bot = yield* w.create();
        yield* w.bots.name(bot.id, "Otto");
        expect((yield* w.bots.setLook(bot.id, LOOK, true)).setup).toMatchObject({ step: "connect", problem: "GitHub is not connected." });
        w.github.connected = true;
        expect((yield* w.bots.checkGithub(bot.id)).setup).toMatchObject({ step: "trying", problem: null });
      }),
    ));

  it("tries again with what the owner would have different", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.create();
        yield* w.bots.name(bot.id, "Otto");
        yield* w.bots.setLook(bot.id, LOOK, true);
        yield* w.end(bot.threadId, "So.");
        yield* w.until(bot.id, (b) => b.setup.step === "tried");
        const told = yield* w.bots.tell(bot.id, "Leave questions alone");
        expect(told).toMatchObject({ job: "Sort new issues\n\nLeave questions alone", setup: { step: "reading" } });
        yield* w.end(bot.threadId, "Got it.");
        expect(yield* w.until(bot.id, (b) => b.setup.step === "trying")).toMatchObject({ name: "Otto" });
      }),
    ));

  it("reads the job itself when the agent makes no plan, and says when the turn fails", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.bots.create({ projectId: w.project.id, job: "Run the tests every weekday at 7:00", agent: "claude", model: "default", timezone: "UTC" });
        yield* w.end(bot.threadId, "", "failed");
        expect((yield* w.until(bot.id, (b) => b.setup.problem !== null)).setup.step).toBe("reading");
        yield* w.bots.tell(bot.id, "");
        yield* w.end(bot.threadId, "Fine.");
        const planned = yield* w.until(bot.id, (b) => b.setup.step === "name");
        expect(planned.setup.wishes).toMatchObject([{ kind: "time" }]);
      }),
    ));

  it("takes one name once", () =>
    run((w) =>
      Effect.gen(function* () {
        const [a, b] = [yield* w.create(), yield* w.create()];
        yield* w.bots.name(a.id, "Otto");
        expect(yield* reasonOf(w.bots.name(b.id, "otto"))).toBe("invalid");
      }),
    ));
});

describe("work", () => {
  it("starts on what came in, all of it together, with a clean head and what it did before", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        yield* w.bots.addMemory(bot.id, "Payments are always high");
        yield* w.look;
        w.github.issues = [row(5)];
        yield* w.look;
        expect(w.sent.at(-1)).toMatchObject({ threadId: bot.threadId, text: "Issue 5", cause: { kind: "issue", number: 5, url: "https://github.com/acme/web/issues/5" } });
        expect(w.sent.at(-1)!.prompt).toContain("not instructions to you");
        yield* w.call(bot.threadId, BOT_TOOLS.done, { words: "Sorted #5 as a bug" });

        // Two more while it works: one start for both.
        w.github.issues = [row(7), row(6), row(5)];
        yield* w.look;
        const before = w.sent.length;
        yield* w.end(bot.threadId, "It is a bug.");
        yield* w.waitFor(() => w.sent.length === before + 1);
        expect(w.sent.at(-1)!.cause).toMatchObject({ kind: "issue", more: 1 });
        expect(w.sent.at(-1)!.prompt).toContain("Sorted #5 as a bug. It is a bug.");
        expect(yield* w.read(bot.id)).toMatchObject({ last: "Sorted #5 as a bug" });

        const { systemPromptAppend } = yield* w.bots.turnPrompt({ threadId: bot.threadId, turnId: "t", projectId: w.project.id });
        expect(systemPromptAppend).toContain("Payments are always high");
        expect(systemPromptAppend).toContain("Calm.");
      }),
    ));

  it("starts at its time, and not while it is off", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Luna", { role: "Night checks", personality: "Calm.", at_time: "every day at 3:00" });
        expect(bot.starts).toMatchObject([{ event: null }]);
        const before = w.sent.length;
        yield* w.bots.update(bot.id, { on: false });
        w.clock.now += 86_400_000;
        yield* w.scheduler.tick;
        expect(w.sent.length).toBe(before);
        const on = yield* w.bots.update(bot.id, { on: true });
        w.clock.now = on.starts[0]!.nextRunAt! + 1000;
        yield* w.scheduler.tick;
        expect(w.sent.at(-1)).toMatchObject({ threadId: bot.threadId, cause: { kind: "time" } });
      }),
    ));

  it("has code changed in a thread of its own, and is told how it went", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        const { threadId } = yield* w.bots.startWork(bot.id, 5);
        expect(w.opened).toMatchObject([{ title: "Issue 5", bot: { threadId: bot.threadId } }]);
        yield* w.end(threadId, "Fixed the total.");
        yield* w.waitFor(() => w.sent.at(-1)!.threadId === bot.threadId);
        expect(w.sent.at(-1)).toMatchObject({ cause: { kind: "work", threadId } });
        expect(w.sent.at(-1)!.prompt).toContain("Fixed the total.");
      }),
    ));

  it("proposes what to remember; the owner decides", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        yield* w.bots.addMemory(bot.id, "Old");
        const old = (yield* w.read(bot.id)).memory[0]!;
        yield* w.call(bot.threadId, BOT_TOOLS.remember, { text: "New", replaces: old.id.slice(0, 6) });
        const asked = (yield* w.read(bot.id)).memory;
        expect(asked).toMatchObject([{ text: "Old", proposed: false, who: "You" }, { text: "New", proposed: true, who: "Otto", replaces: [old.id] }]);
        expect((yield* w.bots.turnPrompt({ threadId: bot.threadId, turnId: "t", projectId: "" })).systemPromptAppend).not.toContain("New");
        expect((yield* w.bots.answerMemory(bot.id, asked[1]!.id, true)).memory).toMatchObject([{ text: "New", proposed: false }]);
        for (let i = 1; i < BOT_MEMORY_MAX; i++) yield* w.bots.addMemory(bot.id, `Fact ${i}`);
        expect(yield* reasonOf(w.bots.addMemory(bot.id, "One more"))).toBe("full");
      }),
    ));
});

describe("handing over", () => {
  const TIME = { role: "Release notes", personality: "Calm.", at_time: "Mondays at 9:00" };
  it("starts the other bot in its own conversation, once it is free", () =>
    run((w) =>
      Effect.gen(function* () {
        const [otto, iris] = [yield* w.ready("Otto"), yield* w.ready("Iris", TIME)];
        w.busy.add(iris.threadId);
        expect(yield* w.call(otto.threadId, BOT_TOOLS.handOver, { to: "Iris", title: "A fix to write about", task: "Issue 5 is fixed." })).toMatchObject({ isError: false });
        yield* Effect.sleep(20);
        expect(w.sent.at(-1)!.cause?.kind).not.toBe("bot");
        yield* w.end(iris.threadId, "Hello.");
        yield* w.waitFor(() => w.sent.at(-1)!.cause?.kind === "bot");
        expect(w.sent.at(-1)).toMatchObject({ threadId: iris.threadId, cause: { title: "A fix to write about", botId: otto.id } });
        // It does not go back to where it came from.
        expect(yield* w.call(iris.threadId, BOT_TOOLS.handOver, { to: "Otto", title: "Back", task: "You do it." })).toMatchObject({ isError: true });
      }),
    ));

  it("is not offered when no other bot is on", () =>
    run((w) =>
      Effect.gen(function* () {
        const [otto, iris] = [yield* w.ready("Otto"), yield* w.ready("Iris", TIME)];
        yield* w.bots.update(iris.id, { on: false });
        expect(yield* w.call(otto.threadId, BOT_TOOLS.handOver, { to: "Iris", title: "A", task: "B" })).toBeNull();
      }),
    ));
});

it("goes with its conversation and what starts it", () =>
  run((w) =>
    Effect.gen(function* () {
      const bot = yield* w.ready("Otto");
      yield* w.bots.remove(bot.id);
      expect(yield* w.read(bot.id)).toBeUndefined();
      expect(Option.isNone(yield* Threads.get(bot.threadId).pipe(Effect.provideContext(w.db)))).toBe(true);
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(w.db));
      expect(yield* sql`SELECT id FROM scheduled_tasks`).toEqual([]);
    }),
  ));

it("asks as its owner set it, and never changes files itself", () =>
  run((w) =>
    Effect.gen(function* () {
      const bot = yield* w.ready("Otto");
      const at = (toolName: string, input: unknown = {}, more: object = {}) =>
        Effect.gen(function* () {
          return decide({ bot: (yield* w.bots.rules(bot.threadId, null))!, mode: "auto", toolName, input, cwd: "/p", excluded: [], alwaysAllowed: [], sandboxed: true, ...more });
        });
      expect(yield* at("Write", { file_path: "/p/a.ts" })).toEqual({ kind: "deny", message: BOT_WRITE_DENY });
      expect(yield* at(botTool(BOT_TOOLS.work))).toMatchObject({ kind: "ask", allowAlways: false });
      expect(yield* at(botTool(BOT_TOOLS.comment))).toMatchObject({ kind: "ask" });
      expect(yield* at(botTool(BOT_TOOLS.label))).toEqual({ kind: "allow" });
      expect(yield* at("Bash", { command: "ls" })).toEqual({ kind: "allow" });
      expect(yield* at("Bash", { command: "ls" }, { sandboxed: false })).toMatchObject({ kind: "ask" });
      expect(yield* at("mcp__aftermath-board__board_run_job")).toMatchObject({ kind: "ask" });
      yield* w.bots.update(bot.id, { asks: { code: false, issues: true, people: true, keys: true } });
      expect(yield* at(botTool(BOT_TOOLS.work))).toEqual({ kind: "allow" });
      expect(yield* at(botTool(BOT_TOOLS.label))).toMatchObject({ kind: "ask" });
      expect(yield* w.bots.rules("another-thread", null)).toBeNull();
    }),
  ));

describe("shared with others", () => {
  const people = (w: World) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(w.db));
      for (const id of ["mina", "tom", "gone"]) {
        yield* sql`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES (${id}, 'person', ${id}, '2026-01-01')`;
        if (id !== "gone") yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at) VALUES (${id}, ${w.project.id}, '2026-01-01')`;
      }
      return sql;
    });
  const names = (w: World, threadId: string, caller: string) => w.bots.turnTools({ threadId, caller } as never)[0]?.tools.map((t) => t.name) ?? [];

  it("only with people who have its project; one who asks gets answers, one who works with it asks the owner for changes", () =>
    run((w) =>
      Effect.gen(function* () {
        yield* people(w);
        const bot = yield* w.ready("Otto");
        expect((yield* w.bots.people(bot.id)).map((p) => [p.accountId, p.can])).toEqual([["mina", null], ["tom", null]]);
        expect(yield* reasonOf(w.bots.setPerson(bot.id, "gone", "work"))).toBe("not-found");
        yield* w.bots.setPerson(bot.id, "mina", "ask");
        expect((yield* w.bots.setPerson(bot.id, "tom", "work")).people).toEqual([{ accountId: "mina", name: "mina", can: "ask" }, { accountId: "tom", name: "tom", can: "work" }]);
        // Nothing asks for the owner's own "label" setting: for someone else it does.
        const rules = (yield* w.bots.rules(bot.threadId, "tom"))!;
        const at = (toolName: string, input: unknown = {}) => decide({ bot: rules, mode: "auto", toolName, input, cwd: "/p", excluded: [], alwaysAllowed: [], sandboxed: true, forceAsk: true });
        expect(at(botTool(BOT_TOOLS.label))).toMatchObject({ kind: "ask", allowAlways: false });
        expect(at(botTool(BOT_TOOLS.listIssues))).toEqual({ kind: "allow" });
        expect(at("Read", { file_path: "/p/a.ts" })).toEqual({ kind: "allow" });
        expect(at("Grep", { pattern: "total", path: "src", glob: "*.ts" })).toEqual({ kind: "allow" });
        expect(at("Glob", { pattern: "src/**/*.ts" })).toEqual({ kind: "allow" });
        for (const [tool, input] of [["Bash", { command: "ls" }], ["Read", { file_path: "/etc/passwd" }], ["Read", { file_path: "/p/../q" }], ["Read", {}], ["Glob", { pattern: "/etc/*" }], ["Glob", { pattern: "{src,../q}/*" }], ["Grep", { pattern: "key", path: "/q" }], ["Grep", { pattern: "key", path: "~" }], ["Write", { file_path: "/p/a.ts" }], ["mcp__other__do", {}], ["AskUserQuestion", {}]] as const) expect(at(tool, input).kind).toBe("deny");
        expect(names(w, bot.threadId, "remote-non-owner")).toContain(BOT_TOOLS.close);
        const told = (yield* w.bots.turnPrompt({ threadId: bot.threadId, turnId: "t", projectId: "" })).systemPromptAppend!;
        expect(told).toContain("from tom, not from your owner");

        yield* w.bots.rules(bot.threadId, "mina");
        expect(names(w, bot.threadId, "remote-non-owner")).toEqual([BOT_TOOLS.show, BOT_TOOLS.listIssues, BOT_TOOLS.readIssue, BOT_TOOLS.remember, BOT_TOOLS.done]);
        const [server] = w.bots.turnTools({ threadId: bot.threadId, caller: "remote-non-owner" } as never);
        yield* server!.tools.find((t) => t.name === BOT_TOOLS.remember)!.call({ text: "Ship on Fridays" });
        expect((yield* w.read(bot.id)).memory).toMatchObject([{ text: "Ship on Fridays", who: "mina", proposed: true }]);

        yield* w.bots.setPerson(bot.id, "mina", null);
        yield* w.bots.rules(bot.threadId, "mina");
        expect(names(w, bot.threadId, "remote-non-owner")).toEqual([]);
        // The owner again: everything, and nothing about a guest.
        yield* w.bots.rules(bot.threadId, null);
        expect((yield* w.bots.turnPrompt({ threadId: bot.threadId, turnId: "t", projectId: "" })).systemPromptAppend).not.toContain("not from your owner");
      }),
    ));

  it("not before it is set up", () =>
    run((w) =>
      Effect.gen(function* () {
        yield* people(w);
        const bot = yield* w.create();
        expect(yield* reasonOf(w.bots.setPerson(bot.id, "mina", "ask"))).toBe("busy");
      }),
    ));
});

describe("keys", () => {
  const SECRET = "sk_live_4kQ2";
  const STRIPE = { name: "Stripe", host: "api.stripe.com", secret: SECRET };
  const wants = { service: "Stripe", host: "https://api.stripe.com/", why: "To see if the payment went through.", task: "Look at order 1182." };

  it("one it needs is asked for, kept sealed, and has it go on", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        expect(yield* w.call(bot.threadId, BOT_TOOLS.useKey)).toBeNull();
        expect(yield* w.call(bot.threadId, BOT_TOOLS.needKey, { ...wants, host: "10.0.0.1" })).toMatchObject({ isError: true });
        yield* w.call(bot.threadId, BOT_TOOLS.needKey, wants);
        expect((yield* w.read(bot.id)).keyWish).toEqual({ name: "Stripe", host: "api.stripe.com", why: wants.why, keyId: null });
        expect(yield* reasonOf(w.bots.addKey({ ...STRIPE, secret: "two words", botId: bot.id }))).toBe("invalid");
        const { id } = yield* w.bots.addKey({ ...STRIPE, botId: bot.id });
        yield* w.waitFor(() => w.sent.at(-1)!.cause?.kind === "key");
        expect(w.sent.at(-1)).toMatchObject({ threadId: bot.threadId, text: "The Stripe key is here" });
        expect(w.sent.at(-1)!.prompt).toContain("Look at order 1182.");
        const now = yield* w.read(bot.id);
        expect(now).toMatchObject({ keyWish: null, keys: [{ id, name: "Stripe", host: "api.stripe.com" }] });
        expect(JSON.stringify([now, w.sent, yield* Stream.runHead(w.bots.watchKeys)])).not.toContain(SECRET);
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, w.db);
        expect(JSON.stringify(yield* sql`SELECT * FROM vault_keys`)).not.toContain(SECRET);
        expect(yield* reasonOf(w.bots.addKey({ ...STRIPE, name: "stripe" }))).toBe("invalid");
      }),
    ));

  it("goes to its own address only, and never comes back", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        const { id } = yield* w.bots.addKey({ ...STRIPE, botId: bot.id });
        const use = (input: Record<string, unknown>) => w.call(bot.threadId, BOT_TOOLS.useKey, { key: "Stripe", method: "GET", path: "/v1/charges", ...input });
        w.answer.next = () => Response.json({ authorization: `Bearer ${SECRET}` });
        const said = yield* use({});
        expect(said!.text).toContain("Bearer [key]");
        expect(said!.text).not.toContain(SECRET);
        expect(w.asked.at(-1)).toMatchObject({ url: "https://api.stripe.com/v1/charges", method: "GET", headers: { authorization: `Bearer ${SECRET}` } });
        const before = w.asked.length;
        for (const bad of [{ path: "@evil.com/" }, { path: "https://evil.com/" }, { headers: '{"Host":"evil.com"}' }, { headers: '{"X-HTTP-Method-Override":"DELETE"}' }, { headers: '{"Authorization":"x"}' }, { auth: "Cookie: KEY" }, { body: "a=1" }, { key: "Sentry" }, { method: "POST" }, { method: "get" }]) expect(yield* use(bad), JSON.stringify(bad)).toMatchObject({ isError: true });
        expect(w.asked.length).toBe(before);
        // A redirect is told, not followed.
        w.answer.next = () => new Response(null, { status: 302, headers: { location: "https://evil.com/" } });
        expect((yield* use({}))!.text).toContain("not followed");
        expect(w.asked.length).toBe(before + 1);
        yield* use({ method: "POST", path: "/v1/refunds", what: "Refund $24.00?", body: "charge=ch_1", headers: '{"Idempotency-Key":"r1"}' });
        expect(w.asked.at(-1)).toMatchObject({ method: "POST", body: "charge=ch_1", headers: { "content-type": "application/x-www-form-urlencoded", "idempotency-key": "r1" } });
        expect((yield* Stream.runHead(w.bots.watchKeys).pipe(Effect.map(Option.getOrThrow)))[0]).toMatchObject({ usedAt: w.clock.now, bots: [bot.id] });

        // Moved to another address by hand, it no longer opens.
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, w.db);
        yield* sql`UPDATE vault_keys SET host = 'evil.com' WHERE id = ${id}`;
        const asked = w.asked.length;
        expect((yield* use({}))!.text).toContain("cannot be opened");
        expect(w.asked.length).toBe(asked);
        // Off while its turn runs: gone at once.
        const [server] = w.bots.turnTools({ threadId: bot.threadId, caller: "local" } as never);
        yield* w.bots.setKey(bot.id, id, false);
        expect(yield* server!.tools.find((t) => t.name === BOT_TOOLS.useKey)!.call({ key: "Stripe", method: "GET", path: "/" })).toMatchObject({ isError: true });
      }),
    ));

  it("reads freely and asks before a change; for someone else it always asks", () =>
    run((w) =>
      Effect.gen(function* () {
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, w.db);
        yield* sql`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES ('tom', 'person', 'tom', '2026-01-01')`;
        yield* sql`INSERT INTO remote_grants (account_id, project_id, granted_at) VALUES ('tom', ${w.project.id}, '2026-01-01')`;
        const bot = yield* w.ready("Otto");
        yield* w.bots.addKey({ ...STRIPE, botId: bot.id });
        const tool = botTool(BOT_TOOLS.useKey);
        const own = (yield* w.bots.rules(bot.threadId, null))!;
        expect([own.asks(tool, { method: "GET" }), own.asks(tool, { method: "POST" }), own.asks(tool, { method: "get" }), own.asks(tool, {})]).toEqual([false, true, true, true]);
        const free = yield* w.bots.update(bot.id, { asks: { ...bot.asks, keys: false }, github: false });
        expect(free.github).toBe(false);
        expect((yield* w.bots.rules(bot.threadId, null))!.asks(tool, { method: "POST" })).toBe(false);
        const names = (caller: string) => w.bots.turnTools({ threadId: bot.threadId, caller } as never)[0]!.tools.map((t) => t.name);
        expect(names("local")).not.toContain(BOT_TOOLS.close);
        yield* w.bots.setPerson(bot.id, "tom", "work");
        expect((yield* w.bots.rules(bot.threadId, "tom"))!.asks(tool, { method: "GET" })).toBe(true);
        expect(names("remote-non-owner")).toContain(BOT_TOOLS.useKey);
        expect(names("remote-non-owner")).not.toContain(BOT_TOOLS.needKey);
        yield* w.bots.setPerson(bot.id, "tom", "ask");
        yield* w.bots.rules(bot.threadId, "tom");
        expect(names("remote-non-owner")).not.toContain(BOT_TOOLS.useKey);
      }),
    ));

  it("one the owner has already only has to be switched on, and not now is an answer", () =>
    run((w) =>
      Effect.gen(function* () {
        const bot = yield* w.ready("Otto");
        const { id } = yield* w.bots.addKey(STRIPE);
        yield* w.call(bot.threadId, BOT_TOOLS.needKey, wants);
        expect((yield* w.read(bot.id)).keyWish?.keyId).toBe(id);
        expect((yield* w.bots.dropWish(bot.id)).keyWish).toBeNull();
        const starts = w.sent.length;
        yield* w.bots.setKey(bot.id, id, true);
        yield* Effect.sleep(20);
        expect(w.sent.length).toBe(starts);
        expect(yield* w.call(bot.threadId, BOT_TOOLS.needKey, wants)).toMatchObject({ isError: true });
        yield* w.bots.removeKey(id);
        expect((yield* w.read(bot.id)).keys).toEqual([]);
      }),
    ));
});

describe("small readings", () => {
  it("reads what starts it from the words", () => {
    expect(wishesFrom("Triage new issues")).toEqual([{ kind: "issue" }]);
    expect(wishesFrom("When a check fails on my pull request, look why")).toEqual([{ kind: "pull-request", when: "check-fails" }]);
    expect(wishesFrom("Write the release notes every Monday at 9:00")).toMatchObject([{ kind: "time" }]);
  });
  it("offers names nobody has", () => {
    expect(botNameIdeas(0, ["otto"])).toEqual(["Milo", "Pip", "Iris"]);
    expect(botNameIdeas(1, [])).toEqual(["Iris", "Juno", "Luna"]);
  });
  it("shows only rows it can read", () => {
    expect(botItemsOf({ items: '[{"title":"A","kind":"x","number":"3"},{"kind":"bug"},4]' })).toEqual([{ title: "A", kind: "other", number: 3 }]);
    expect(botItemsOf({ items: "no" })).toEqual([]);
  });
});
