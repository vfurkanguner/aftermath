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
import {
  HAND_IN_FAILING_PREFIX,
  HAND_IN_PASSED_LINE,
  HAND_IN_REFUSALS_MAX,
  HAND_IN_REFUSED_PREFIX,
  type HandInOutcome,
  handInFailingLine,
  handInRefusedLine,
} from "./hand-in-checks.js";

/*
 * AFT-608: a completed run's card goes to Review only after the harness ran its checks (here a
 * scripted outcome through the `handInChecks` seam). Failed, it stays in In progress with a fix
 * run carrying the output; after `HAND_IN_REFUSALS_MAX` refusals in a row it is handed in anyway.
 * Built on the AFT-565 harness below
 * (originally: AFT-565 (regression): a card's agent stopped for the owner's decision, its run ended with an
 * empty diff, and the card went to Review, where the review could only say "changes" (an approve
 * needs a change) and fix rounds were spent until "rounds used up"; the question never reached the
 * owner. Now such a run stops in In progress with `needs-decision`: no review, no round spent. The
 * runs here are the owner's replies on the card's chat (`turn-started` with the owner's origin),
 * the engine's own path to a tracked run that needs no agent.)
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
const withCard = (
  outcome: HandInOutcome,
  body: (s: Setup) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  pipeline = true,
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hand-in-")));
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
        yield* Layer.build(kanbanEngineLayer({ dataDir: root, pipelineDefault: pipeline, handInChecks: () => Effect.succeed(outcome) }).pipe(Layer.provide(services))),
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

const failing: HandInOutcome = { kind: "failed", failures: [{ label: "unit tests: app", tail: "expected 201, got 200" }] };

/** The owner's reply turn on the card's chat, which changes the code, then ends. */
const changeAndComplete = (s: Setup, turnId: string) =>
  Effect.gen(function* () {
    yield* s.emit(started(turnId));
    for (let i = 0; i < 100 && !(yield* liveRunKinds).some((k) => k.endsWith(":running")); i++) yield* Effect.sleep(20);
    writeFileSync(join(s.worktree, "app.ts"), "export const a = 2;\n");
    // Committed: AFT-604 keeps uncommitted work out of Review before any check runs.
    git(s.worktree, "commit", "-q", "-am", "change");
    yield* s.emit(completed(turnId));
  });

const lines = Effect.map(CardActivity.list("card-1", 50), (l) => l.map((a) => a.text));

gitTest("pass: the checks passed, the card goes to Review", { timeout: 60_000 }, () =>
  withCard({ kind: "passed" }, (s) =>
    Effect.gen(function* () {
      yield* changeAndComplete(s, "turn-1");
      const card = yield* cardWhen((c) => c.column !== "in_progress");
      expect(card?.column).toBe("review");
      expect(yield* lines).toContain(HAND_IN_PASSED_LINE);
    }),
  ),
);

gitTest("fail: the card stays in In progress and a fix run gets the output", { timeout: 60_000 }, () =>
  withCard(failing, (s) =>
    Effect.gen(function* () {
      yield* changeAndComplete(s, "turn-1");
      for (let i = 0; i < 100 && !(yield* lines).some((l) => l.startsWith(HAND_IN_REFUSED_PREFIX)); i++) yield* Effect.sleep(50);
      expect(yield* lines).toContain(handInRefusedLine(failing.kind === "failed" ? failing.failures : [], 1, HAND_IN_REFUSALS_MAX));
      const card = Option.getOrNull(yield* Cards.get("card-1"));
      expect(card?.column).toBe("in_progress");
      for (let i = 0; i < 100 && !(yield* liveRunKinds).some((k) => k.startsWith("fix:")); i++) yield* Effect.sleep(20);
      expect((yield* liveRunKinds).some((k) => k.startsWith("fix:"))).toBe(true);
      expect((yield* liveRunKinds).some((k) => k.startsWith("review:"))).toBe(false);
      // No review round is spent on a refusal.
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.autoRounds).toBe(0);
    }),
  ),
);

gitTest("cap: after the refusals in a row, the card is handed in with its failures", { timeout: 60_000 }, () =>
  withCard(failing, (s) =>
    Effect.gen(function* () {
      for (let i = 1; i <= HAND_IN_REFUSALS_MAX; i++) {
        yield* CardActivity.add("card-1", handInRefusedLine(failing.kind === "failed" ? failing.failures : [], i, HAND_IN_REFUSALS_MAX));
      }
      yield* changeAndComplete(s, "turn-1");
      const card = yield* cardWhen((c) => c.column !== "in_progress");
      expect(card?.column).toBe("review");
      expect((yield* lines).some((l) => l.startsWith(HAND_IN_FAILING_PREFIX))).toBe(true);
    }),
  ),
);

/** The card's own agent moves its card into Code Review from inside its run's turn. */
const selfMove = (s: Setup, turnId: string) =>
  s.engine.move({
    cardId: "card-1",
    toColumn: "review",
    toIndex: 0,
    confirmInterrupt: false,
    agent: { callerTurnId: turnId, callerThreadId: "thread-1", expectFrom: "in_progress", label: "Claude", caller: "local", starterAccountId: undefined },
  });

/** The owner's reply turn starts a run on the card, and the change is committed (the turn still live). */
const startAndChange = (s: Setup, turnId: string) =>
  Effect.gen(function* () {
    yield* s.emit(started(turnId));
    for (let i = 0; i < 100 && !(yield* liveRunKinds).some((k) => k.endsWith(":running")); i++) yield* Effect.sleep(20);
    writeFileSync(join(s.worktree, "app.ts"), "export const a = 2;\n");
    git(s.worktree, "commit", "-q", "-am", "change");
  });

gitTest("self-move: the agent's own move into Review is refused with the checks' output, and its run goes on", { timeout: 60_000 }, () =>
  withCard(failing, (s) =>
    Effect.gen(function* () {
      yield* startAndChange(s, "turn-1");
      const err = yield* selfMove(s, "turn-1").pipe(Effect.flip);
      expect(err).toMatchObject({ _tag: "AgentMoveRefused" });
      expect((err as { message: string }).message).toContain("expected 201, got 200");
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("in_progress");
      expect(yield* liveRunKinds).toEqual(["reply:running"]);
      expect((yield* lines).some((l) => l.startsWith(HAND_IN_REFUSED_PREFIX))).toBe(true);
    }),
  ),
);

gitTest("self-move at the cap: the move goes on, the failures handed in with the card", { timeout: 60_000 }, () =>
  withCard(failing, (s) =>
    Effect.gen(function* () {
      for (let i = 1; i <= HAND_IN_REFUSALS_MAX; i++) {
        yield* CardActivity.add("card-1", handInRefusedLine(failing.kind === "failed" ? failing.failures : [], i, HAND_IN_REFUSALS_MAX));
      }
      yield* startAndChange(s, "turn-1");
      yield* selfMove(s, "turn-1");
      expect(Option.getOrNull(yield* Cards.get("card-1"))?.column).toBe("review");
      expect((yield* lines).some((l) => l.startsWith(HAND_IN_FAILING_PREFIX))).toBe(true);
    }),
  ),
);

gitTest("pipeline off: the checks still run at the hand-in; failing, the card parks in Review with them, no fix run", { timeout: 60_000 }, () =>
  withCard(
    failing,
    (s) =>
      Effect.gen(function* () {
        yield* changeAndComplete(s, "turn-1");
        const card = yield* cardWhen((c) => c.column !== "in_progress");
        expect(card?.column).toBe("review");
        expect(yield* lines).toContain(handInFailingLine(failing.kind === "failed" ? failing.failures : [], 0));
        yield* Effect.sleep(200);
        expect((yield* liveRunKinds).some((k) => k.startsWith("fix:"))).toBe(false);
      }),
    false,
  ),
);
