import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, Effect, Layer, Option, PubSub, Stream } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService, type ThreadActivity } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import {
  acceptanceGateQuestion,
  acceptanceMoveRefusal,
  acceptanceMoveRefusedCopy,
  approvedAcceptance,
  approveResumes,
  parseAcceptanceInput,
} from "./card-fields.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";

/*
 * AFT-609 (engine flow): with the owner's acceptance gate on, a feature card's run never reaches
 * Review before the owner approved its acceptance tests: not when its run ends (it waits in In
 * progress with the gate's question), and not by its agent's own move into Review. The owner's OK
 * on a card waiting for it resumes the agent; a new record after the OK waits again.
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

const NOW = "2026-12-19T10:00:00.000Z";
const TESTS = [{ file: "e2e/export.spec.ts", name: "exports the new CSV columns", kind: "e2e", checks: "the download has the new header" }];
const recorded = () => {
  const parsed = parseAcceptanceInput({ tests: TESTS }, NOW);
  if (!("acceptance" in parsed)) throw new Error(parsed.refused);
  return parsed.acceptance;
};

interface Setup {
  readonly worktree: string;
  readonly emit: (a: ThreadActivity) => Effect.Effect<void>;
  readonly engine: KanbanEngine["Service"];
}

/** A git project with one feature card in In progress (gate on, `acceptance` stored), its thread and worktree, and its engine. */
const withCard = (
  acceptance: string | null,
  body: (s: Setup) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "acceptance-gate-")));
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
        description: "Export the new CSV columns.",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
        cardType: "feature",
      });
      yield* Cards.setAcceptanceGate("card-1", true);
      yield* Cards.setAcceptance("card-1", acceptance);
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
      yield* Effect.sleep(50);
      const emit = (a: ThreadActivity) => PubSub.publish(hub, a).pipe(Effect.asVoid);
      yield* body({ worktree, emit, engine });
    }).pipe(Effect.scoped, Effect.provide(dbLayer(root))),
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

const cardWhen = (done: (c: Cards.CardRow) => boolean) =>
  Effect.gen(function* () {
    let card = Option.getOrNull(yield* Cards.get("card-1"));
    for (let i = 0; i < 100 && (card === null || !done(card)); i++) {
      yield* Effect.sleep(50);
      card = Option.getOrNull(yield* Cards.get("card-1"));
    }
    return card;
  });

const runKinds = Effect.map(CardRuns.listForCard("card-1", 20), (runs) => runs.map((r) => `${r.kind}:${r.state}`));

/** A run of the card that writes and commits product code, then completes. */
const codeRun = (s: Setup, turnId: string) =>
  Effect.gen(function* () {
    yield* s.emit(started(turnId));
    for (let i = 0; i < 100 && (yield* runKinds).length === 0; i++) yield* Effect.sleep(20);
    writeFileSync(join(s.worktree, "app.ts"), "export const a = 2;\n");
    git(s.worktree, "commit", "-qam", "new columns");
    yield* s.emit(completed(turnId));
  });

const agentMove = (engine: KanbanEngine["Service"], forOwner = false) =>
  engine.move({
    cardId: "card-1",
    toColumn: "review",
    toIndex: 0,
    confirmInterrupt: false,
    agent: {
      callerTurnId: "turn-1",
      callerThreadId: "thread-1",
      expectFrom: "in_progress",
      label: "Claude",
      caller: "local",
      starterAccountId: undefined,
      ...(forOwner ? { forOwner: true } : {}),
    },
  });

gitTest("gate on, tests not approved: a run with a code change waits in In progress with the gate's question, no review", { timeout: 60_000 }, () =>
  withCard(JSON.stringify(recorded()), (s) =>
    Effect.gen(function* () {
      yield* codeRun(s, "turn-1");
      const card = yield* cardWhen((c) => c.column !== "in_progress" || c.attention !== null);
      expect(card?.column).toBe("in_progress");
      expect(card?.attention).toBe("needs-decision");
      expect(card?.lastError).toBe(acceptanceGateQuestion(recorded()));
      yield* Effect.sleep(200);
      expect(yield* runKinds).toEqual(["reply:completed"]);
    }),
  ),
);

gitTest("gate on, tests approved: the same run goes to Review", { timeout: 60_000 }, () =>
  withCard(JSON.stringify(approvedAcceptance(recorded(), NOW)), (s) =>
    Effect.gen(function* () {
      yield* codeRun(s, "turn-1");
      const card = yield* cardWhen((c) => c.column !== "in_progress");
      expect(card?.column).toBe("review");
      expect(card?.attention).toBeNull();
    }),
  ),
);

gitTest("gate on, tests not approved: the agent's own move into Review is refused; the owner's passes", { timeout: 60_000 }, () =>
  withCard(JSON.stringify(recorded()), (s) =>
    Effect.gen(function* () {
      writeFileSync(join(s.worktree, "app.ts"), "export const a = 2;\n");
      git(s.worktree, "commit", "-qam", "new columns");
      const refused = yield* agentMove(s.engine).pipe(Effect.flip);
      expect(refused).toMatchObject({ _tag: "AgentMoveRefused", message: acceptanceMoveRefusedCopy(acceptanceGateQuestion(recorded())) });
      expect(Option.getOrThrow(yield* Cards.get("card-1")).column).toBe("in_progress");
      // A move the owner asked for from their own chat, or the owner's drag, goes in.
      yield* agentMove(s.engine, true);
      expect(Option.getOrThrow(yield* Cards.get("card-1")).column).toBe("review");
    }),
  ),
);

gitTest("the owner's OK on a card waiting for it resumes the agent; a new record after the OK waits again", { timeout: 60_000 }, () =>
  withCard(JSON.stringify(recorded()), (s) =>
    Effect.gen(function* () {
      yield* codeRun(s, "turn-1");
      const waiting = yield* cardWhen((c) => c.attention !== null);
      expect(waiting?.attention).toBe("needs-decision");
      // ApproveAcceptanceTests: the OK is stored, and the wait is the gate's, so the agent resumes.
      expect(
        approveResumes({
          gate: true,
          column: waiting!.column,
          attention: waiting!.attention,
          message: waiting!.lastError,
          acceptance: recorded(),
        }),
      ).toBe(true);
      yield* Cards.setAcceptance("card-1", JSON.stringify(approvedAcceptance(recorded(), NOW)));
      yield* s.engine.resume("card-1", "local", undefined);
      expect(s.engine.liveRunOf("card-1")?.kind).toBe("resume");
      // The agent records new tests: the OK is gone, and the gate holds its move again.
      const after = Option.getOrThrow(yield* Cards.get("card-1"));
      const again = recorded();
      expect(again.approvedAt).toBeNull();
      expect(
        acceptanceMoveRefusal({
          byAgent: true,
          from: "in_progress",
          toColumn: "review",
          type: after.cardType,
          kind: after.kind,
          gate: after.acceptanceGate === 1,
          acceptance: again,
        }),
      ).not.toBeNull();
    }),
  ),
);

gitTest("gate on, and the agent asked its own question: the card waits on that question, and the OK does not resume it", { timeout: 60_000 }, () =>
  withCard(JSON.stringify(recorded()), (s) =>
    Effect.gen(function* () {
      yield* s.emit(started("turn-1"));
      for (let i = 0; i < 100 && (yield* runKinds).length === 0; i++) yield* Effect.sleep(20);
      const question = "Keep the old CSV columns, or switch to the new schema?";
      expect(s.engine.askOwner({ threadId: "thread-1", turnId: "turn-1", question })).toBe(true);
      yield* s.emit(completed("turn-1"));
      const card = yield* cardWhen((c) => c.attention !== null);
      expect(card?.attention).toBe("needs-decision");
      expect(card?.lastError).toBe(question);
      expect(
        approveResumes({ gate: true, column: card!.column, attention: card!.attention, message: card!.lastError, acceptance: recorded() }),
      ).toBe(false);
    }),
  ),
);

describe("the pure parts", () => {
  const base = { from: "in_progress", type: "feature" as const, kind: null, gate: true, acceptance: recorded() };

  test("only an agent's move past In progress is held, and only while the gate waits", () => {
    for (const toColumn of ["review", "test", "merge", "done"]) {
      expect(acceptanceMoveRefusal({ ...base, byAgent: true, toColumn })).not.toBeNull();
    }
    for (const toColumn of ["todo", "backlog", "in_progress"]) {
      expect(acceptanceMoveRefusal({ ...base, byAgent: true, toColumn })).toBeNull();
    }
    expect(acceptanceMoveRefusal({ ...base, byAgent: false, toColumn: "review" })).toBeNull();
    expect(acceptanceMoveRefusal({ ...base, byAgent: true, toColumn: "review", gate: false })).toBeNull();
    expect(acceptanceMoveRefusal({ ...base, byAgent: true, toColumn: "review", acceptance: approvedAcceptance(recorded(), NOW) })).toBeNull();
    expect(acceptanceMoveRefusal({ ...base, byAgent: true, toColumn: "review", type: "chore" })).toBeNull();
  });

  test("the OK resumes only a card waiting on the gate", () => {
    const wait = { gate: true, column: "in_progress", attention: "needs-decision", message: acceptanceGateQuestion(recorded()), acceptance: recorded() };
    expect(approveResumes(wait)).toBe(true);
    // AFT-613: the gate turned off while the card waited on its question: the wait is still the
    // gate's, so the OK ends it (else nothing would start and nothing would say to press Resume).
    expect(approveResumes({ ...wait, gate: false })).toBe(true);
    expect(approveResumes({ ...wait, attention: null })).toBe(false);
    expect(approveResumes({ ...wait, column: "review" })).toBe(false);
    // Gate on, but the run ended with the agent's own question (it wins over the gate's): the OK
    // does not answer it, so nothing resumes.
    expect(approveResumes({ ...wait, message: "Keep the old CSV columns, or switch?" })).toBe(false);
    expect(approveResumes({ ...wait, message: "No change: the run ended without a last message" })).toBe(false);
  });
});
