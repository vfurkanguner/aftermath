import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Option, PubSub, Stream } from "effect";
import type { SqlClient } from "effect/sql";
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
import { DECISION_ANSWERED_LINE, UNCOMMITTED_KEPT_LINE } from "./owner-decision.js";
import { commitBeforeReviewCopy } from "./pipeline.js";

/*
 * AFT-565 (regression): a card's agent stopped for the owner's decision, its run ended with an
 * empty diff, and the card went to Review, where the review could only say "changes" (an approve
 * needs a change) and fix rounds were spent until "rounds used up"; the question never reached the
 * owner. Now such a run stops in In progress with `needs-decision`: no review, no round spent. The
 * runs here are the owner's replies on the card's chat (`turn-started` with the owner's origin),
 * the engine's own path to a tracked run that needs no agent.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const quiet = <T>(): T =>
  new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : key === "status" ? () => "idle" : () => Effect.void) }) as T;

interface Setup {
  readonly worktree: string;
  readonly emit: (a: ThreadActivity) => Effect.Effect<void>;
  readonly engine: KanbanEngine["Service"];
}

/** A git project with one card in In progress (its thread and active worktree), and its engine. */
const withCard = (body: (s: Setup) => Effect.Effect<void, unknown, SqlClient.SqlClient>) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "owner-decision-")));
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

const liveRunKinds = Effect.map(CardRuns.listForCard("card-1", 20), (runs) => runs.map((r) => `${r.kind}:${r.state}`));

gitTest("a run that ends with an empty diff waits for the owner's decision in In progress, not in Review", { timeout: 60_000 }, () =>
  withCard(({ emit }) =>
    Effect.gen(function* () {
      yield* emit(started("turn-1"));
      yield* cardWhen((c) => c.attention === null);
      // The agent wrote nothing: the worktree has no change since its base and no commit.
      yield* emit(completed("turn-1"));
      const card = yield* cardWhen((c) => c.column !== "in_progress" || c.attention !== null);
      expect(card?.column).toBe("in_progress");
      expect(card?.attention).toBe("needs-decision");
      expect(card?.lastError).toBe("No change: the run ended without a last message");
      // No review was requested and no round spent.
      yield* Effect.sleep(200);
      expect(yield* liveRunKinds).toEqual(["reply:completed"]);
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.autoRounds).toBe(0);
    }),
  ),
);

gitTest("a run that asked the owner keeps the card in In progress with the question, even with a change", { timeout: 60_000 }, () =>
  withCard(({ emit, engine, worktree }) =>
    Effect.gen(function* () {
      yield* emit(started("turn-1"));
      yield* cardWhen((c) => c.attention === null);
      for (let i = 0; i < 100 && (yield* liveRunKinds).length === 0; i++) yield* Effect.sleep(20);
      writeFileSync(join(worktree, "notes.md"), "Two ways to go.\n");
      const question = "Keep the old CSV columns, or switch to the new schema?";
      expect(engine.askOwner({ threadId: "thread-1", turnId: "turn-1", question })).toBe(true);
      // Another turn (no live run of its own) cannot ask.
      expect(engine.askOwner({ threadId: "thread-1", turnId: "turn-other", question })).toBe(false);
      yield* emit(completed("turn-1"));
      const card = yield* cardWhen((c) => c.column !== "in_progress" || c.attention !== null);
      expect(card?.column).toBe("in_progress");
      expect(card?.attention).toBe("needs-decision");
      expect(card?.lastError).toBe(question);
      yield* Effect.sleep(200);
      expect(yield* liveRunKinds).toEqual(["reply:completed"]);
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.autoRounds).toBe(0);
      const lines = (yield* CardActivity.list("card-1", 20)).map((l) => l.text);
      expect(lines).toContain(`Waiting for the owner's decision: ${question}`);
    }),
  ),
);

gitTest("the owner's answer clears the decision and starts a run with it; a run with a change still goes to Review", { timeout: 60_000 }, () =>
  withCard(({ emit, worktree }) =>
    Effect.gen(function* () {
      yield* Cards.setAttention("card-1", "needs-decision", "Keep the old CSV columns?");
      // The owner answers in the card's chat: the reply is the next run's instruction.
      yield* emit(started("turn-2"));
      const answered = yield* cardWhen((c) => c.attention === null);
      expect(answered?.attention).toBeNull();
      expect(answered?.column).toBe("in_progress");
      for (let i = 0; i < 100 && (yield* liveRunKinds).length === 0; i++) yield* Effect.sleep(20);
      expect(yield* liveRunKinds).toEqual(["reply:running"]);
      const lines = (yield* CardActivity.list("card-1", 20)).map((l) => l.text);
      expect(lines).toContain(DECISION_ANSWERED_LINE);
      // That run changes the code (and commits it: AFT-604): it goes to Review as before.
      writeFileSync(join(worktree, "app.ts"), "export const a = 2;\n");
      git(worktree, "commit", "-qam", "new schema");
      yield* emit(completed("turn-2"));
      const card = yield* cardWhen((c) => c.column !== "in_progress");
      expect(card?.column).toBe("review");
      expect(card?.attention).toBeNull();
    }),
  ),
);

/*
 * AFT-604 (regression): a run that completed with its work left uncommitted went to Review, and
 * the review failed with the generic "could not start". Now the card stays in In progress with the
 * named reason (`failed`, so Resume asks the agent to commit): no review is requested.
 */
gitTest("a run that completes with uncommitted work stays in In progress with a named reason, no review", { timeout: 60_000 }, () =>
  withCard(({ emit, worktree }) =>
    Effect.gen(function* () {
      yield* emit(started("turn-1"));
      yield* cardWhen((c) => c.attention === null);
      for (let i = 0; i < 100 && (yield* liveRunKinds).length === 0; i++) yield* Effect.sleep(20);
      writeFileSync(join(worktree, "app.ts"), "export const a = 2;\n");
      yield* emit(completed("turn-1"));
      const card = yield* cardWhen((c) => c.column !== "in_progress" || c.attention !== null);
      expect(card?.column).toBe("in_progress");
      expect(card?.attention).toBe("failed");
      expect(card?.lastError).toBe(commitBeforeReviewCopy(["app.ts"]));
      yield* Effect.sleep(200);
      expect(yield* liveRunKinds).toEqual(["reply:completed"]);
      const lines = (yield* CardActivity.list("card-1", 20)).map((l) => l.text);
      expect(lines).toContain(UNCOMMITTED_KEPT_LINE);
    }),
  ),
);
