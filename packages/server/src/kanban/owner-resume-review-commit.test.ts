import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_MAX_RUNNING_KEY } from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { gitTest } from "../test-support/git-test.js";
import { RESUME_WORKTREE_COPY, resumeBusyCopy } from "./agent-tools.js";
import { KanbanEngine, kanbanEngineLayer } from "./engine.js";
import { commitBeforeReviewCopy, ownerResumeRestarts, reviewCommitRefusal } from "./pipeline.js";

/*
 * AFT-604 (2026-12-18, seen on Rovenue): an errored card asked for Resume, but `board_resume_card`
 * only released runs paused by a retry or a rate limit (`resumeNow`): "nothing waits". The owner
 * had to move the card to To do and back. And a card moved into Review with uncommitted work got a
 * review that failed with the generic "could not start", while Done and the merge queue name the
 * reason. Now: `resumeForOwner` restarts an errored run as the Resume button does, and a move into
 * Review with uncommitted work is refused, saying so.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ACCOUNT = "claude-default";

/** A service whose every method returns a no-op Effect (or `idle` for a thread's status). */
const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      if (key === "status") return () => "idle";
      return () => Effect.void;
    },
  }) as T;

const services = Layer.mergeAll(
  Layer.succeed(ChatService, stub<ChatService["Service"]>()),
  Layer.succeed(AccountService, stub<AccountService["Service"]>({ get: () => Effect.succeed({ status: "ok" }) })),
  Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
);

type Engine = KanbanEngine["Service"];

const base = (projectId: string) =>
  ({ projectId, description: "", agent: "claude" as const, model: "m", permissionMode: "auto" as const, accountId: ACCOUNT }) as const;

/** A project at `path` with `setup` run on it, the engine built (pipeline off), then `body`. */
const withEngine = <A>(
  dir: string,
  path: string,
  setup: (projectId: string) => Effect.Effect<void, unknown, SqlClient.SqlClient>,
  body: (engine: Engine) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path });
      yield* setup(project.id);
      const engine = Context.get(
        yield* Layer.build(kanbanEngineLayer({ dataDir: dir, pipelineDefault: false }).pipe(Layer.provide(services))),
        KanbanEngine,
      );
      return yield* body(engine);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );

const tempDir = (prefix: string) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
};

describe("board_resume_card restarts an errored run (engine.resumeForOwner)", () => {
  /** `card-1` In progress with `attention`, one agent slot held by outside work (its restart queues). */
  const withErrored = <A>(attention: "failed" | "interrupted" | "harness-error" | null, body: (engine: Engine) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
    const dir = tempDir("owner-resume-");
    mkdirSync(join(dir, "proj"));
    return withEngine(
      dir,
      join(dir, "proj"),
      (projectId) =>
        Effect.gen(function* () {
          yield* Cards.insert({ ...base(projectId), id: "card-1", column: "in_progress", rank: "a0", title: "errored" });
          if (attention !== null) yield* Cards.setAttention("card-1", attention, "The card's run could not start.");
          yield* Settings.set(BOARD_MAX_RUNNING_KEY, "1");
        }),
      (engine) =>
        Effect.gen(function* () {
          expect(yield* engine.acquireExternalSlot("outside")).toBe(true);
          return yield* body(engine);
        }),
    );
  };

  for (const attention of ["failed", "interrupted", "harness-error"] as const) {
    test(`a ${attention} card is restarted as the Resume button does`, () =>
      withErrored(attention, (engine) =>
        Effect.gen(function* () {
          // The old tool's only path: nothing paused, so nothing to do.
          expect(yield* engine.resumeNow("card-1")).toBe(false);
          let asked = 0;
          const outcome = yield* engine.resumeForOwner("card-1", "local", undefined, () => {
            asked += 1;
            return true;
          });
          expect(outcome.kind).toBe("restarted");
          expect(asked).toBe(1);
          const live = engine.liveRunOf("card-1");
          expect(live?.kind).toBe("resume");
          const row = yield* CardRuns.get(live!.id);
          expect(Option.getOrThrow(row).state).toBe("queued");
        }),
      ));
  }

  test("a card with no error is left alone, and no start is asked for", () =>
    withErrored(null, (engine) =>
      Effect.gen(function* () {
        let asked = 0;
        const outcome = yield* engine.resumeForOwner("card-1", "local", undefined, () => {
          asked += 1;
          return true;
        });
        expect(outcome).toEqual({ kind: "nothing" });
        expect(asked).toBe(0);
        expect(engine.liveRunOf("card-1")).toBeUndefined();
      }),
    ));

  test("a turn out of starts restarts nothing", () =>
    withErrored("failed", (engine) =>
      Effect.gen(function* () {
        const outcome = yield* engine.resumeForOwner("card-1", "local", undefined, () => false);
        expect(outcome).toEqual({ kind: "capped" });
        expect(engine.liveRunOf("card-1")).toBeUndefined();
        expect(Option.getOrThrow(yield* Cards.get("card-1")).attention).toBe("failed");
      }),
    ));
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

gitTest("a move into Review with uncommitted work is refused with a named reason, then goes in once committed", { timeout: 60_000 }, async () => {
  const root = tempDir("review-commit-");
  const proj = join(root, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "app.ts"), "export const a = 1;\n");
  git(proj, "add", ".");
  git(proj, "commit", "-q", "-m", "base");
  const baseSha = git(proj, "rev-parse", "HEAD");
  writeFileSync(join(proj, ".git", "info", "exclude"), ".aftermath/\n");
  git(proj, "worktree", "add", "-q", ".aftermath/worktrees/t", "-b", "aftermath/t");
  const repo = join(proj, ".aftermath", "worktrees", "t");
  writeFileSync(join(repo, "app.ts"), "export const a = 2;\n");
  writeFileSync(join(repo, "new.ts"), "export const b = 1;\n");

  await withEngine(
    root,
    proj,
    (projectId) =>
      Effect.gen(function* () {
        yield* Cards.insert({ ...base(projectId), id: "card-1", column: "in_progress", rank: "a0", title: "fix a" });
        yield* Threads.insert({ id: "thread-1", projectId, title: "fix a", agent: "claude", model: "m", permissionMode: "auto", accountId: ACCOUNT });
        yield* Cards.setThread("card-1", "thread-1");
        yield* Worktrees.insert({
          id: "wt-1",
          projectId,
          cardId: "card-1",
          threadId: null,
          path: repo,
          branch: "aftermath/t",
          baseRef: "main",
          baseSha,
          baseDirty: false,
          state: "active",
        });
      }),
    (engine) =>
      Effect.gen(function* () {
        // The owner's drag: a named reason, the card stays.
        const owner = yield* engine.move({ cardId: "card-1", toColumn: "review", toIndex: 0, confirmInterrupt: false }).pipe(Effect.flip);
        expect(owner).toMatchObject({ _tag: "CardInvalid", reason: "uncommitted-review" });
        // An agent's move (the card's own run, or the owner's chat): the refusal names the files.
        const agent = yield* engine
          .move({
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
            },
          })
          .pipe(Effect.flip);
        expect(agent).toMatchObject({ _tag: "AgentMoveRefused", message: commitBeforeReviewCopy(["app.ts", "new.ts"]) });
        expect(Option.getOrThrow(yield* Cards.get("card-1")).column).toBe("in_progress");
        // Committed: the move goes in.
        git(repo, "add", "-A");
        git(repo, "commit", "-q", "-m", "fix a");
        yield* engine.move({ cardId: "card-1", toColumn: "review", toIndex: 0, confirmInterrupt: false });
        expect(Option.getOrThrow(yield* Cards.get("card-1")).column).toBe("review");
      }),
  );
});

describe("the pure parts", () => {
  test("Review lets a clean or unread worktree in, and generated e2e output alone", () => {
    expect(reviewCommitRefusal([])).toBeNull();
    expect(reviewCommitRefusal(null)).toBeNull();
    expect(reviewCommitRefusal(["e2e/artifacts/run/report.json"])).toBeNull();
  });

  test("Review refuses the card's own uncommitted work, naming a few files", () => {
    expect(reviewCommitRefusal(["a.ts", "e2e/artifacts/x.json"])).toBe(
      "Commit your work before Review: the card's worktree has uncommitted changes (1 file: a.ts). Commit them, then move the card again. Nothing was changed.",
    );
    expect(commitBeforeReviewCopy(["a", "b", "c", "d", "e"])).toContain("(5 files: a, b, c and 2 more)");
  });

  test("only an errored card with nothing live restarts", () => {
    for (const attention of ["failed", "interrupted", "review-error", "test-error", "harness-error"] as const) {
      expect(ownerResumeRestarts({ attention, live: false })).toBe(true);
      expect(ownerResumeRestarts({ attention, live: true })).toBe(false);
    }
    for (const attention of [null, "needs-decision", "rule-file", "cancelled", "rounds-exhausted", "main-conflict"] as const) {
      expect(ownerResumeRestarts({ attention, live: false })).toBe(false);
    }
  });

  test("a refused restart says why", () => {
    expect(resumeBusyCopy("running")).toContain("already has a run going");
    expect(resumeBusyCopy("not-in-progress")).toContain("cannot be restarted where the card is now");
    expect(RESUME_WORKTREE_COPY).toContain("worktree could not be read");
  });
});
