import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Option, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService, type ThreadActivity } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { RUNNER_TROUBLE_PREFIX } from "../runner-runs/trouble.js";

/*
 * AFT-630: a card run placed on a runner machine whose runner was lost (or refused it, or its work
 * could not come back) ends its turn failed with the runner-trouble prefix. The board makes that
 * the harness's error ("harness-error", its streak, a "Harness: Runner machine" card on repeats):
 * never the card's failure, never retried by itself, no round spent. A turn that ran on the runner
 * and failed there is the card's own failure, as a local one.
 */

const dirs: string[] = [];
/** The threads the board sent a turn to (the chat stub's `sendFromBoard`). */
const sends: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AGENT = { agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" } as const;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const quiet = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "workspaceChanged" ? Effect.void : key === "status" ? () => "idle" : () => Effect.void) }) as T;

interface Setup {
  readonly worktree: string;
  readonly emit: (a: ThreadActivity) => Effect.Effect<void>;
  readonly engine: KanbanEngine["Service"];
}

/** A git project with one card in In progress (its thread and active worktree), and its engine. */
const withCard = (body: (s: Setup) => Effect.Effect<void, unknown, SqlClient.SqlClient>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "runner-runs-engine-")));
  dirs.push(root);
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const worktree = join(proj, ".aftermath", "worktrees", "t");
  const db = dbLayer(root);
  return Effect.runPromise(
    Effect.gen(function* () {
      const hub = yield* PubSub.unbounded<ThreadActivity>();
      const chat = new Proxy(
        {},
        {
          get: (_t, key) =>
            key === "then"
              ? undefined
              : key === "activity"
                ? Stream.fromPubSub(hub)
                : key === "status"
                  ? () => "idle"
                  : key === "turnActivity"
                    ? () => null
                    : key === "sendFromBoard"
                      ? (threadId: string) => Effect.sync(() => (sends.push(threadId), { turnId: `turn-sent-${sends.length}` }))
                    : key === "addTurnTools" || key === "addTurnPrompt" || key === "shiftTurnClocks"
                      ? () => undefined
                      : () => Effect.void,
        },
      ) as ChatService["Service"];
      const services = Layer.mergeAll(
        Layer.succeed(ChatService, chat),
        Layer.succeed(AccountService, quiet<AccountService["Service"]>()),
        Layer.succeed(ThreadHub, quiet<ThreadHub["Service"]>()),
      );
      const project = yield* Projects.insertOrGet({ name: "p", path: proj });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column: "in_progress",
        rank: "a0",
        title: "export format",
        description: "Rule: stop and wait for the owner before changing the CSV columns.",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* Threads.insert({ id: "thread-1", projectId: project.id, title: "export format", agent: "claude", model: "m", permissionMode: "auto", accountId: "claude-default" });
      yield* Cards.setThread("card-1", "thread-1");
      yield* Worktrees.insert({
        id: "wt-1",
        projectId: project.id,
        cardId: "card-1",
        threadId: null,
        path: worktree,
        branch: "aftermath/t",
        baseRef: "main",
        baseSha,
        baseDirty: false,
        state: "active",
      });
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: true }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      // The engine subscribes to the activity stream as its layer builds: let it start reading.
      yield* Effect.sleep(50);
      const emit = (a: ThreadActivity) => PubSub.publish(hub, a).pipe(Effect.asVoid);
      yield* body({ worktree, emit, engine });
    }).pipe(Effect.scoped, Effect.provide(db)),
  );
};

const started = (turnId: string): ThreadActivity => ({ type: "turn-started", threadId: "thread-1", turnId, origin: "owner" });
const completed = (turnId: string): ThreadActivity => ({
  type: "turn-ended",
  threadId: "thread-1",
  turnId,
  outcome: "completed",
  origin: "owner",
  at: Date.now(),
});

/** Polls the card until `done` holds (or ~5 s pass), and returns it. */
const cardWhen = (done: (c: Cards.CardRow) => boolean) =>
  Effect.gen(function* () {
    let card = Option.getOrNull(yield* Cards.get("card-1"));
    for (let i = 0; i < 100 && (card === null || !done(card)); i++) {
      yield* Effect.sleep(50);
      card = Option.getOrNull(yield* Cards.get("card-1"));
    }
    return card;
  });

const failed = (turnId: string, message: string): ThreadActivity => ({
  type: "turn-ended",
  threadId: "thread-1",
  turnId,
  outcome: "failed",
  message,
  origin: "owner",
  at: Date.now(),
});

const runStates = Effect.map(CardRuns.listForCard("card-1", 20), (runs) => runs.map((r) => `${r.kind}:${r.state}`));

gitTest("a lost runner is the harness's error: the card stays in In progress with harness-error, no retry, no round", { timeout: 60_000 }, () =>
  withCard(({ emit }) =>
    Effect.gen(function* () {
      yield* emit(started("turn-1"));
      for (let i = 0; i < 100 && (yield* runStates).length === 0; i++) yield* Effect.sleep(20);
      const lost = `${RUNNER_TROUBLE_PREFIX}Lost linux-box during the run. The work so far is kept.`;
      yield* emit(failed("turn-1", lost));
      const card = yield* cardWhen((c) => c.attention !== null);
      expect(card?.column).toBe("in_progress");
      expect(card?.attention).toBe("harness-error");
      expect(card?.lastError ?? "").toContain("Lost linux-box");
      yield* Effect.sleep(300);
      expect(yield* runStates).toEqual(["reply:failed"]);
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.autoRounds).toBe(0);
    }),
  ),
);

gitTest("a turn that failed on the runner itself is the card's failure, as a local one", { timeout: 60_000 }, () =>
  withCard(({ emit }) =>
    Effect.gen(function* () {
      yield* emit(started("turn-1"));
      for (let i = 0; i < 100 && (yield* runStates).length === 0; i++) yield* Effect.sleep(20);
      yield* emit(failed("turn-1", "The agent crashed on linux-box"));
      const card = yield* cardWhen((c) => c.attention !== null);
      expect(card?.attention).toBe("failed");
    }),
  ),
);

type Placed = Parameters<Parameters<KanbanEngine["Service"]["setRunPlacement"]>[0]>[0];

gitTest("the run placement is asked right before the send; a column no machine can run now fails the start with why", { timeout: 60_000 }, () =>
  withCard(({ engine }) =>
    Effect.gen(function* () {
      sends.length = 0;
      const asked: Placed[] = [];
      engine.setRunPlacement((p) => Effect.sync(() => (asked.push(p), { where: "wait" as const, text: "No machine can run the Implement column now. linux-box: Not connected now" })));
      // Resume needs a card that stopped: an interrupted one.
      yield* Cards.setAttention("card-1", "interrupted", null);
      yield* engine.resume("card-1", "local");
      const card = yield* cardWhen((c) => c.attention !== null && c.attention !== "interrupted");
      expect(asked.map((p) => [p.cardId, p.kind, p.threadId])).toEqual([["card-1", "resume", "thread-1"]]);
      expect(sends).toEqual([]);
      expect(card?.lastError ?? "").toContain("No machine can run the Implement column now");
    }),
  ),
);

gitTest("a run placed on a runner is sent as usual (the chat routes the turn); its end is handled as a local one", { timeout: 60_000 }, () =>
  withCard(({ engine, emit }) =>
    Effect.gen(function* () {
      sends.length = 0;
      let released = false;
      engine.setRunPlacement(() => Effect.succeed({ where: "runner" as const, release: () => void (released = true) }));
      // Resume needs a card that stopped: an interrupted one.
      yield* Cards.setAttention("card-1", "interrupted", null);
      yield* engine.resume("card-1", "local");
      for (let i = 0; i < 100 && sends.length === 0; i++) yield* Effect.sleep(20);
      expect(sends).toEqual(["thread-1"]);
      expect(released).toBe(false);
      yield* emit({ type: "turn-ended", threadId: "thread-1", turnId: "turn-sent-1", outcome: "failed", message: `${RUNNER_TROUBLE_PREFIX}linux-box refused the run.`, origin: "board", at: Date.now() } as ThreadActivity);
      const card = yield* cardWhen((c) => c.attention === "harness-error");
      expect(card?.attention).toBe("harness-error");
      expect(yield* runStates).toEqual(["resume:failed"]);
    }),
  ),
);

gitTest("a run of a card that must stay sandboxed turns its thread's sandbox on before the send; another card's stays off", { timeout: 60_000 }, async () => {
  for (const marked of ["no", "card", "goal"] as const) {
    await withCard(({ engine }) =>
      Effect.gen(function* () {
        sends.length = 0;
        yield* Threads.setSandbox("thread-1", "off");
        if (marked === "card") yield* Cards.keepSandboxed("card-1");
        if (marked === "goal") {
          // Its first prompt holds the goal's title, which someone else wrote.
          const own = Option.getOrThrow(yield* Cards.get("card-1"));
          yield* Cards.insert({ ...AGENT, id: "goal-1", projectId: own.projectId, column: "backlog", rank: "a0", title: "goal", description: "", kind: "goal" });
          yield* Cards.setNonOwnerAuthor("goal-1", "acc");
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE cards SET parent_id = 'goal-1' WHERE id = 'card-1'`;
        }
        yield* Cards.setAttention("card-1", "interrupted", null);
        yield* engine.resume("card-1", "local");
        for (let i = 0; i < 100 && sends.length === 0; i++) yield* Effect.sleep(20);
        expect(sends).toEqual(["thread-1"]);
        expect(Option.getOrUndefined(yield* Threads.get("thread-1"))?.sandbox).toBe(marked === "no" ? "off" : "on");
      }),
    );
  }
});
