import { randomUUID } from "node:crypto";
import {
  BOARD_MAX_RUNNING_KEY,
  type BoardColumn,
  CardBusy,
  CardInvalid,
  CardNotFound,
  type CardRunKind,
  MAX_RUNNING_DEFAULT,
  MAX_RUNNING_MAX,
  MAX_RUNNING_MIN,
  START_UNDO_MS,
  UndoExpired,
  WorktreeError,
} from "@aftermath/contracts";
import {
  Cause,
  Context,
  Duration,
  Effect,
  Fiber,
  FiberSet,
  Layer,
  Option,
  PubSub,
  type Scope,
  Semaphore,
  Stream,
} from "effect";
import { SqlClient } from "effect/sql";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import * as Worktrees from "../db/worktrees.js";
import type { WorktreeRow } from "../db/worktrees.js";
import {
  createWorktree,
  ensureExcluded,
  pickSlug,
  reattach,
  repoFacts,
  worktreeStatus,
} from "../git/worktree.js";
import { continuePrompt, firstPrompt } from "./prompt.js";
import { needsRebalance, rankAt, rebalance } from "./ranks.js";
import { slugify } from "./slug.js";

/*
 * The kanban engine: the only thing that starts a card run. A run starts only from an owner
 * move into In Progress (after its server-side undo window), the owner's Resume, the owner's
 * own chat reply, or a queue promotion of a run requested in THIS process. Boot interrupts
 * every unfinished run (`recoverCardRuns`) and this engine starts with no live run, so nothing
 * a previous process requested can ever start.
 *
 * Every transition runs under the project's `Semaphore(1)` (shared with the board service's
 * card mutations) and goes through `CardRuns.setState`'s compare-and-set, so two actors can
 * never both claim a run. Every reaction to a turn is idempotent by `(runId, turnId)`.
 *
 * Logs carry ids, states and reason tags only: never a title, a path, a prompt or git output.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));
const logRun = (runId: string, state: string) => log(`card run ${runId} ${state}`);
const logWorktree = (what: string) => log(`worktree ${what}`);

/** A broadcast to every board (slots or the limit changed). */
export const ALL_PROJECTS = "*";

/** Fixed copy for a start that failed; the drawer and the run history show it. */
const START_FAILURE_COPY: Partial<Record<WorktreeError["reason"], string>> = {
  "not-git": "The project is not a git repository.",
  "no-commits": "The project has no commits yet.",
  "git-timeout": "git took too long to respond.",
  "git-error": "git could not prepare the card's worktree.",
  "slug-exhausted": "No free branch name is left for this card.",
  "worktree-missing": "The worktree folder is missing.",
  "branch-missing": "The card's branch no longer exists.",
  "branch-checked-out": "The card's branch is checked out in another worktree.",
  "unsafe-input": "The card's worktree record is not valid.",
  unsupported: "This git version cannot run card worktrees safely.",
};
const GENERIC_START_FAILURE = "The card's run could not start.";
const MODEL_UNAVAILABLE = "The card's agent or model is not available.";
const ATTACHMENT_FAILURE = "An image of the card could not be sent.";
/** `card_runs.error` of a run the owner stopped from the chat or the card. */
const USER_INTERRUPT_REASON = "user";
/** Tries of `pickSlug` + `setSlug` when another card took the slug in between. */
const SLUG_ATTEMPTS = 3;

/**
 * A live run of this process. `window`: in its undo window (`pending` in the DB); `reserved`
 * says whether it holds a slot (decided at drop time, so the toast never changes underneath
 * the owner). `starting`: claimed, the worktree/thread/turn are being made (`pending` or
 * `queued` in the DB). `running`: a turn is in flight (`running` in the DB).
 */
export interface LiveRun {
  readonly id: string;
  readonly cardId: string;
  readonly projectId: string;
  readonly kind: CardRunKind;
  phase: "window" | "queued" | "starting" | "running";
  reserved: boolean;
  readonly startsAtMs: number | null;
  readonly requestedAt: string;
  threadId: string | null;
  turnId: string | null;
}

export type MissingState = "missing" | "branch-missing";

export interface StartInfo {
  readonly runId: string;
  readonly queued: boolean;
  readonly undoMs: number;
}

export interface KanbanEngineShape {
  /** Runs `effect` under the project's card lock (every card mutation of that project). */
  readonly withProject: <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** Signals the project's board watchers (`ALL_PROJECTS`: every board). */
  readonly changed: (projectId: string) => Effect.Effect<void>;
  /** A subscription to board change signals (project ids, or `ALL_PROJECTS`). */
  readonly subscribe: Effect.Effect<PubSub.Subscription<string>, never, Scope.Scope>;
  readonly liveRunOf: (cardId: string) => LiveRun | undefined;
  readonly usedSlots: () => number;
  readonly maxRunning: () => number;
  readonly missingOf: (cardId: string) => MissingState | undefined;
  readonly setMissing: (cardId: string, state: MissingState | null) => void;
  readonly move: (p: {
    readonly cardId: string;
    readonly toColumn: BoardColumn;
    readonly toIndex: number;
    readonly confirmInterrupt: boolean;
  }) => Effect.Effect<StartInfo | null, CardNotFound | CardBusy | CardInvalid>;
  readonly undo: (cardId: string, runId: string) => Effect.Effect<void, CardNotFound | UndoExpired>;
  readonly resume: (cardId: string) => Effect.Effect<StartInfo, CardNotFound | CardBusy>;
  readonly stop: (cardId: string) => Effect.Effect<void, CardNotFound>;
  readonly setMaxRunning: (n: number) => Effect.Effect<number, CardInvalid>;
  /** Diagnostics: live undo fibers and runs by phase. */
  readonly stats: () => {
    readonly timers: number;
    readonly pending: number;
    readonly queued: number;
    readonly running: number;
  };
}

export class KanbanEngine extends Context.Service<KanbanEngine, KanbanEngineShape>()(
  "aftermath/KanbanEngine",
) {}

/** A stored limit, clamped; the default when unset or unreadable. */
export const parseMaxRunning = (raw: Option.Option<string>): number => {
  if (Option.isNone(raw)) return MAX_RUNNING_DEFAULT;
  const n = Number.parseInt(raw.value, 10);
  if (!Number.isInteger(n)) return MAX_RUNNING_DEFAULT;
  return Math.min(MAX_RUNNING_MAX, Math.max(MAX_RUNNING_MIN, n));
};

/** A rank no fractional-indexing key can equal (`~` sorts after every base-62 digit). */
const TEMP_RANK_PREFIX = "~";

/**
 * Puts the card at `index` of `column` (the card itself left out of the count, `index`
 * clamped). One row update; a key longer than `RANK_MAX_LENGTH` rebalances the whole column in
 * one transaction. Runs under the project lock, so a rank collision is a defect.
 */
export const placeCard = (card: Pick<CardRow, "id" | "projectId" | "column" | "rank">, column: BoardColumn, index: number) =>
  Effect.gen(function* () {
    const ranks = yield* Cards.neighbours(card.projectId, column);
    const others = card.column === column ? ranks.filter((r) => r !== card.rank) : ranks;
    const rank = rankAt(others, index);
    if (!needsRebalance(rank)) {
      yield* Cards.move(card.id, column, rank).pipe(Effect.orDie);
      return rank;
    }
    const sql = yield* SqlClient.SqlClient;
    const rows = (yield* Cards.listByProject(card.projectId)).filter(
      (r) => r.column === column && r.id !== card.id,
    );
    const at = Math.min(Math.max(Math.trunc(index), 0), rows.length);
    const ids = rows.map((r) => r.id);
    ids.splice(at, 0, card.id);
    const keys = rebalance(ids.length);
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const [i, id] of ids.entries()) yield* Cards.move(id, column, `${TEMP_RANK_PREFIX}${i}`);
          for (const [i, id] of ids.entries()) yield* Cards.move(id, column, keys[i] ?? `${TEMP_RANK_PREFIX}${i}`);
        }),
      )
      .pipe(Effect.orDie);
    return keys[at] ?? rank;
  });

export const kanbanEngineLayer = Layer.effect(
  KanbanEngine,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const chat = yield* ChatService;
    const hub = yield* ThreadHub;
    const scope = yield* Effect.scope;

    let maxRunning = parseMaxRunning(yield* Settings.get(BOARD_MAX_RUNNING_KEY).pipe(withDb));

    const runs = new Map<string, LiveRun>();
    const turnIndex = new Map<string, string>();
    const undoFibers = new Map<string, Fiber.Fiber<void>>();
    const missing = new Map<string, MissingState>();
    const projectLocks = new Map<string, Semaphore.Semaphore>();
    const gitLocks = new Map<string, Semaphore.Semaphore>();
    const promoteLock = yield* Semaphore.make(1);
    const starts = yield* FiberSet.make();
    const signals = yield* PubSub.unbounded<string>();
    yield* Effect.addFinalizer(() => PubSub.shutdown(signals));

    const lockOf = (locks: Map<string, Semaphore.Semaphore>, key: string) => {
      let lock = locks.get(key);
      if (lock === undefined) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(key, lock);
      }
      return lock;
    };
    const withProject: KanbanEngineShape["withProject"] = (projectId, effect) =>
      Semaphore.withPermit(lockOf(projectLocks, projectId), effect);
    const withGit = <A, E, R>(projectId: string, effect: Effect.Effect<A, E, R>) =>
      Semaphore.withPermit(lockOf(gitLocks, projectId), effect);

    const usedSlots = () => {
      let used = 0;
      for (const run of runs.values()) {
        if (run.phase === "starting" || run.phase === "running" || (run.phase === "window" && run.reserved)) {
          used += 1;
        }
      }
      return used;
    };

    let lastBroadcastSlots = 0;
    /** The project's boards; every board too when the slots in use changed (`runningAll`). */
    const changed = (projectId: string) =>
      Effect.suspend(() => {
        const used = usedSlots();
        const all = used !== lastBroadcastSlots;
        lastBroadcastSlots = used;
        return PubSub.publish(signals, all ? ALL_PROJECTS : projectId).pipe(Effect.asVoid);
      });

    const liveRunOf = (cardId: string) => {
      for (const run of runs.values()) if (run.cardId === cardId) return run;
      return undefined;
    };

    const forget = (run: LiveRun) =>
      Effect.sync(() => {
        if (runs.get(run.id) === run) runs.delete(run.id);
        if (run.turnId !== null && turnIndex.get(run.turnId) === run.id) turnIndex.delete(run.turnId);
      });

    const threadIdle = (threadId: string | null) => threadId === null || hub.status(threadId) === "idle";

    const now = () => new Date().toISOString();

    const getCard = (cardId: string) =>
      Cards.get(cardId).pipe(
        withDb,
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.fail(new CardNotFound({ cardId })),
            onSome: Effect.succeed,
          }),
        ),
      );

    /** Ends a run that failed to start: `failed` with the fixed copy, attention `failed`. */
    const failRun = (run: LiveRun, message: string) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          const ok = yield* CardRuns.setState(run.id, ["pending", "queued", "running"], "failed", {
            error: message,
            endedAt: now(),
          }).pipe(withDb);
          if (ok) {
            yield* Cards.setAttention(run.cardId, "failed", message).pipe(withDb);
            yield* logRun(run.id, "failed");
          }
          yield* forget(run);
        }),
      ).pipe(Effect.andThen(changed(run.projectId)));

    /** Whether `run` is still this engine's claimed start (not cancelled meanwhile). */
    const stillStarting = (run: LiveRun) => runs.get(run.id) === run && run.phase === "starting";

    /** The card's worktree, created (first start) or re-attached (after a removal). */
    const ensureWorktree = (card: CardRow, root: string): Effect.Effect<WorktreeRow, WorktreeError> =>
      Effect.gen(function* () {
        const existing = yield* Worktrees.byCard(card.id).pipe(withDb);
        if (Option.isNone(existing)) {
          // Slug picking and the create are atomic per project: two first starts never race
          // for one slug, and the exclude line is in place before every create.
          return yield* withGit(
            card.projectId,
            Effect.gen(function* () {
              const facts = yield* repoFacts(root);
              if (facts.headSha === null) return yield* Effect.fail(new WorktreeError({ reason: "no-commits" }));
              const others = (yield* Cards.listByProject(card.projectId).pipe(withDb)).filter((c) => c.id !== card.id);
              const taken = new Set(others.flatMap((c) => (c.slug === null ? [] : [c.slug])));
              let slug: string | null = null;
              for (let attempt = 0; attempt < SLUG_ATTEMPTS && slug === null; attempt += 1) {
                const candidate = yield* pickSlug(root, card.slug ?? slugify(card.title), taken);
                const set = yield* Cards.setSlug(card.id, candidate).pipe(
                  withDb,
                  Effect.as(true),
                  Effect.catchTag("SlugTaken", () => Effect.succeed(false)),
                  Effect.orDie,
                );
                if (set) slug = candidate;
                else taken.add(candidate);
              }
              if (slug === null) return yield* Effect.fail(new WorktreeError({ reason: "slug-exhausted" }));
              yield* ensureExcluded(facts.commonDir);
              const created = yield* createWorktree(root, slug, facts.headSha);
              const row = yield* Worktrees.insert({
                id: randomUUID(),
                projectId: card.projectId,
                cardId: card.id,
                threadId: card.threadId,
                path: created.path,
                branch: created.branch,
                baseRef: facts.headRef,
                baseSha: facts.headSha,
                baseDirty: facts.dirty,
              }).pipe(withDb);
              missing.delete(card.id);
              yield* logWorktree("created");
              return row;
            }),
          );
        }
        const w = existing.value;
        const status = yield* worktreeStatus(root, w.path, w.branch);
        if (status === "active") {
          if (w.state === "removed") yield* Worktrees.markActive(w.id).pipe(withDb);
          missing.delete(card.id);
          return w;
        }
        if (status === "branch-missing") {
          missing.set(card.id, "branch-missing");
          return yield* Effect.fail(new WorktreeError({ reason: "branch-missing" }));
        }
        // The folder is gone. After the owner's "Remove worktree" it is re-attached to its
        // own branch (never a second branch); gone otherwise, the owner presses Recreate.
        if (w.state !== "removed") {
          missing.set(card.id, "missing");
          return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
        }
        yield* reattach(root, w.path, w.branch);
        yield* Worktrees.markActive(w.id).pipe(withDb);
        missing.delete(card.id);
        yield* logWorktree("reattached");
        return w;
      }).pipe(Effect.tapError((e) => logWorktree(`failed:${e.reason}`)));

    /** The send step, under the project lock. `requeue`: the thread is busy (an owner turn). */
    const send = (run: LiveRun, threadId: string) =>
      withProject(
        run.projectId,
        Effect.gen(function* () {
          if (!stillStarting(run)) return "gone" as const;
          if (!threadIdle(threadId)) {
            yield* CardRuns.setState(run.id, ["pending", "queued"], "queued").pipe(withDb);
            run.phase = "queued";
            yield* logRun(run.id, "queued");
            return "requeue" as const;
          }
          const card = yield* Cards.get(run.cardId).pipe(withDb);
          if (Option.isNone(card)) return "gone" as const;
          const lastStarted = yield* CardRuns.latestStarted(run.cardId).pipe(withDb);
          const text = Option.isNone(lastStarted)
            ? firstPrompt(card.value)
            : continuePrompt(card.value, lastStarted.value);
          const images = (yield* Cards.unsentImages(run.cardId).pipe(withDb)).map((i) => i.id);
          // The claim: only a run still pending or queued becomes running.
          const claimed = yield* CardRuns.setState(run.id, ["pending", "queued"], "running", {
            startedAt: now(),
          }).pipe(withDb);
          if (!claimed) {
            yield* forget(run);
            return "gone" as const;
          }
          const sent = yield* chat.sendFromBoard(threadId, text, images).pipe(Effect.result);
          if (sent._tag === "Failure") {
            const error = sent.failure;
            if (error._tag === "ThreadBusy") {
              yield* CardRuns.setState(run.id, "running", "queued", { startedAt: null }).pipe(withDb);
              run.phase = "queued";
              yield* logRun(run.id, "queued");
              return "requeue" as const;
            }
            return yield* Effect.fail(error._tag === "AttachmentRejected" ? ATTACHMENT_FAILURE : GENERIC_START_FAILURE);
          }
          const { turnId } = sent.success;
          yield* CardRuns.setState(run.id, "running", "running", { turnId }).pipe(withDb);
          run.turnId = turnId;
          run.phase = "running";
          turnIndex.set(turnId, run.id);
          yield* Cards.markSent(images, run.id).pipe(withDb);
          yield* logRun(run.id, "running");
          return "running" as const;
        }),
      );

    /** A claimed run: worktree, thread, then the turn. Forked; never awaited by an RPC. */
    const start = (run: LiveRun): Effect.Effect<void> =>
      Effect.gen(function* () {
        const card = yield* Cards.get(run.cardId).pipe(withDb);
        const project = Option.isSome(card) ? yield* Projects.get(card.value.projectId).pipe(withDb) : Option.none();
        if (Option.isNone(card) || Option.isNone(project)) {
          yield* withProject(
            run.projectId,
            CardRuns.setState(run.id, ["pending", "queued"], "cancelled", { endedAt: now() }).pipe(withDb),
          );
          yield* forget(run);
          return;
        }
        const worktree = yield* ensureWorktree(card.value, project.value.path).pipe(
          Effect.mapError((e) => START_FAILURE_COPY[e.reason] ?? GENERIC_START_FAILURE),
        );
        if (!stillStarting(run)) return;
        let threadId = card.value.threadId;
        if (threadId === null) {
          const thread = yield* chat
            .createThreadInternal({
              projectId: card.value.projectId,
              agent: card.value.agent,
              model: card.value.model,
              permissionMode: card.value.permissionMode,
              title: card.value.title,
            })
            .pipe(Effect.mapError(() => MODEL_UNAVAILABLE));
          const sql = yield* SqlClient.SqlClient;
          const bound = yield* sql
            .withTransaction(
              Effect.gen(function* () {
                yield* Worktrees.bindThread(worktree.id, thread.id);
                return yield* Cards.setThread(card.value.id, thread.id);
              }),
            )
            .pipe(withDb, Effect.orDie);
          if (!bound) return yield* Effect.fail(GENERIC_START_FAILURE);
          threadId = thread.id;
          yield* hub.workspaceChanged;
        } else if (worktree.threadId === null) {
          yield* Worktrees.bindThread(worktree.id, threadId).pipe(withDb);
          yield* hub.workspaceChanged;
        }
        run.threadId = threadId;
        const outcome = yield* send(run, threadId);
        yield* changed(run.projectId);
        if (outcome === "requeue") yield* promote;
      }).pipe(
        Effect.catch((message: string) => failRun(run, message).pipe(Effect.andThen(promote))),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : log(`card run ${run.id} start failed internally`).pipe(
                Effect.andThen(failRun(run, GENERIC_START_FAILURE)),
                Effect.andThen(promote),
                Effect.catchCause(() => Effect.void),
              ),
        ),
        withDb,
      );

    const forkStart = (run: LiveRun) => FiberSet.run(starts, start(run)).pipe(Effect.asVoid);

    /**
     * Fills free slots with queued runs, in queue order: per project the In Progress rank,
     * across projects the earlier request first. A queued run whose thread is busy waits.
     * Claiming is synchronous, so no run is claimed twice.
     */
    const promote: Effect.Effect<void> = Semaphore.withPermit(
      promoteLock,
      Effect.gen(function* () {
        if (usedSlots() >= maxRunning) return;
        let anyQueued = false;
        for (const run of runs.values()) if (run.phase === "queued") anyQueued = true;
        if (!anyQueued) return;
        const order = yield* CardRuns.live().pipe(withDb);
        const queues = new Map<string, LiveRun[]>();
        for (const row of order) {
          const run = runs.get(row.id);
          if (run === undefined || row.column !== "in_progress") continue;
          const list = queues.get(row.projectId) ?? [];
          list.push(run);
          queues.set(row.projectId, list);
        }
        const claimed: LiveRun[] = [];
        while (usedSlots() < maxRunning) {
          let best: LiveRun | undefined;
          for (const list of queues.values()) {
            const head = list.find((r) => r.phase === "queued" && runs.get(r.id) === r && threadIdle(r.threadId));
            if (head !== undefined && (best === undefined || head.requestedAt < best.requestedAt)) best = head;
          }
          if (best === undefined) break;
          best.phase = "starting";
          claimed.push(best);
        }
        for (const run of claimed) {
          yield* logRun(run.id, "starting");
          yield* forkStart(run);
          yield* changed(run.projectId);
        }
      }),
    ).pipe(Effect.catchCause(() => log("card queue promotion failed (database)")));

    /** The undo window closed: start (a reserved slot, idle thread) or queue. */
    const windowClosed = (runId: string) =>
      Effect.gen(function* () {
        const run = runs.get(runId);
        if (run === undefined || run.phase !== "window") return;
        if (run.reserved && threadIdle(run.threadId)) {
          run.phase = "starting";
          yield* logRun(run.id, "starting");
          yield* forkStart(run);
          return;
        }
        const ok = yield* CardRuns.setState(run.id, "pending", "queued").pipe(withDb);
        if (!ok) {
          yield* forget(run);
          return;
        }
        run.phase = "queued";
        run.reserved = false;
        yield* logRun(run.id, "queued");
      });

    const forkUndo = (run: LiveRun) =>
      Effect.gen(function* () {
        const fiber = yield* Effect.sleep(Duration.millis(START_UNDO_MS)).pipe(
          Effect.andThen(withProject(run.projectId, windowClosed(run.id))),
          Effect.andThen(changed(run.projectId)),
          Effect.andThen(promote),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log(`card run ${run.id} window failed`),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (undoFibers.get(run.id) === fiber) undoFibers.delete(run.id);
            }),
          ),
          Effect.forkIn(scope),
        );
        undoFibers.set(run.id, fiber);
      });

    const insertLive = (
      card: CardRow,
      kind: CardRunKind,
      phase: LiveRun["phase"],
      opts: { reserved: boolean; fromColumn: BoardColumn | null; fromRank: string | null; startsAtMs: number | null },
    ) =>
      Effect.gen(function* () {
        const requestedAt = now();
        const row = yield* CardRuns.insert({
          id: randomUUID(),
          cardId: card.id,
          kind,
          state: phase === "window" ? "pending" : "queued",
          fromColumn: opts.fromColumn,
          fromRank: opts.fromRank,
          titleSnapshot: card.title,
          descriptionSnapshot: card.description,
          contentRev: card.contentRev,
          requestedAt,
          startsAt: opts.startsAtMs === null ? null : new Date(opts.startsAtMs).toISOString(),
        }).pipe(withDb);
        if (card.attention !== null) yield* Cards.setAttention(card.id, null, null).pipe(withDb);
        const run: LiveRun = {
          id: row.id,
          cardId: card.id,
          projectId: card.projectId,
          kind,
          phase,
          reserved: opts.reserved,
          startsAtMs: opts.startsAtMs,
          requestedAt,
          threadId: card.threadId,
          turnId: null,
        };
        runs.set(run.id, run);
        return run;
      });

    const move: KanbanEngineShape["move"] = ({ cardId, toColumn, toIndex, confirmInterrupt }) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const outcome = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const live = liveRunOf(card.id);
            const from = card.column;
            if (from === "in_progress" && toColumn !== "in_progress") {
              if (live !== undefined) {
                if (live.phase === "running") {
                  if (!confirmInterrupt) return yield* Effect.fail(new CardBusy({ reason: "running" }));
                  const stopped = yield* CardRuns.setState(live.id, "running", "stopped", { endedAt: now() }).pipe(withDb);
                  yield* forget(live);
                  if (stopped) yield* logRun(live.id, "stopped");
                  if (live.threadId !== null) yield* chat.interruptTurn(live.threadId);
                } else {
                  // Only a window's fiber is interrupted: past the window it may be promoting.
                  const fiber = live.phase === "window" ? undoFibers.get(live.id) : undefined;
                  if (fiber !== undefined) yield* Fiber.interrupt(fiber);
                  const cancelled = yield* CardRuns.setState(live.id, ["pending", "queued"], "cancelled", {
                    endedAt: now(),
                  }).pipe(withDb);
                  yield* forget(live);
                  if (cancelled) yield* logRun(live.id, "cancelled");
                }
              }
              yield* placeCard(card, toColumn, toIndex).pipe(withDb);
              if (card.attention !== null) yield* Cards.setAttention(card.id, null, null).pipe(withDb);
              return { start: null, freed: live !== undefined };
            }
            if (toColumn === "in_progress" && from !== "in_progress") {
              if (live !== undefined) return yield* Effect.fail(new CardInvalid({ reason: "column" }));
              yield* placeCard(card, toColumn, toIndex).pipe(withDb);
              const reserved = usedSlots() < maxRunning;
              const run = yield* insertLive(card, card.threadId === null ? "first" : "continue", "window", {
                reserved,
                fromColumn: from,
                fromRank: card.rank,
                startsAtMs: Date.now() + START_UNDO_MS,
              });
              yield* forkUndo(run);
              yield* logRun(run.id, "pending");
              return { start: { runId: run.id, queued: !reserved, undoMs: START_UNDO_MS }, freed: false };
            }
            // Within a column, or between two columns that are not In Progress. Within In
            // Progress this changes the queue order.
            yield* placeCard(card, toColumn, toIndex).pipe(withDb);
            return { start: null, freed: false };
          }),
        );
        yield* changed(first.projectId);
        if (outcome.freed) yield* promote;
        return outcome.start;
      });

    const undo: KanbanEngineShape["undo"] = (cardId, runId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            const run = runs.get(runId);
            if (run === undefined || run.cardId !== card.id || run.phase !== "window") {
              return yield* Effect.fail(new UndoExpired({ runId }));
            }
            const fiber = undoFibers.get(run.id);
            if (fiber !== undefined) yield* Fiber.interrupt(fiber);
            const row = yield* CardRuns.get(run.id).pipe(withDb);
            const cancelled = yield* CardRuns.setState(run.id, "pending", "cancelled", { endedAt: now() }).pipe(withDb);
            yield* forget(run);
            if (!cancelled) return yield* Effect.fail(new UndoExpired({ runId }));
            yield* logRun(run.id, "cancelled");
            const fromColumn = Option.isSome(row) ? row.value.fromColumn : null;
            const fromRank = Option.isSome(row) ? row.value.fromRank : null;
            if (fromColumn === null) return;
            const back =
              fromRank === null
                ? false
                : yield* Cards.move(card.id, fromColumn, fromRank).pipe(
                    withDb,
                    Effect.as(true),
                    Effect.catchTag("RankTaken", () => Effect.succeed(false)),
                    Effect.orDie,
                  );
            if (!back) yield* placeCard(card, fromColumn, 0).pipe(withDb);
          }),
        );
        yield* changed(first.projectId);
        yield* promote;
      });

    const resume: KanbanEngineShape["resume"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const start = yield* withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            if (card.column !== "in_progress") return yield* Effect.fail(new CardBusy({ reason: "not-in-progress" }));
            const live = liveRunOf(card.id);
            if (live !== undefined) {
              return yield* Effect.fail(
                new CardBusy({
                  reason: live.phase === "running" ? "running" : live.phase === "queued" ? "queued" : "starting",
                }),
              );
            }
            if (card.attention === null) return yield* Effect.fail(new CardBusy({ reason: "not-interrupted" }));
            // No undo window: the owner pressed a button. Admitted at once when a slot is free.
            const run = yield* insertLive(card, "resume", "queued", {
              reserved: false,
              fromColumn: null,
              fromRank: null,
              startsAtMs: null,
            });
            const admitted = usedSlots() < maxRunning && threadIdle(run.threadId);
            if (admitted) {
              run.phase = "starting";
              yield* logRun(run.id, "starting");
              yield* forkStart(run);
            } else {
              yield* logRun(run.id, "queued");
            }
            return { runId: run.id, queued: !admitted, undoMs: 0 };
          }),
        );
        yield* changed(first.projectId);
        return start;
      });

    const stop: KanbanEngineShape["stop"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* withProject(
          first.projectId,
          Effect.suspend(() => {
            const live = liveRunOf(cardId);
            // It ends as `interrupted` through the turn's own end.
            return live !== undefined && live.phase === "running" && live.threadId !== null
              ? chat.interruptTurn(live.threadId)
              : Effect.void;
          }),
        );
      });

    const setMaxRunning: KanbanEngineShape["setMaxRunning"] = (n) =>
      Effect.gen(function* () {
        if (!Number.isInteger(n) || n < MAX_RUNNING_MIN || n > MAX_RUNNING_MAX) {
          return yield* Effect.fail(new CardInvalid({ reason: "max-running" }));
        }
        yield* Settings.set(BOARD_MAX_RUNNING_KEY, String(n)).pipe(withDb);
        maxRunning = n;
        // Raising the limit promotes; lowering it never interrupts anything.
        yield* PubSub.publish(signals, ALL_PROJECTS);
        yield* promote;
        return n;
      });

    /** An owner's own reply on a card thread. */
    const ownerTurnStarted = (threadId: string, turnId: string) =>
      Effect.gen(function* () {
        const found = yield* Cards.byThread(threadId).pipe(withDb);
        if (Option.isNone(found)) return;
        const projectId = found.value.projectId;
        yield* withProject(
          projectId,
          Effect.gen(function* () {
            const card = yield* Cards.get(found.value.id).pipe(withDb);
            if (Option.isNone(card)) return;
            const live = liveRunOf(card.value.id);
            const inReview = card.value.column === "review";
            // A reply in Review moves the card back; a reply in In Progress with no live run is
            // tracked. A reply is never queued: it is the owner's direct action (it uses a slot).
            if (!inReview && !(card.value.column === "in_progress" && live === undefined)) return;
            const run = yield* insertLive(card.value, "reply", "queued", {
              reserved: false,
              fromColumn: null,
              fromRank: null,
              startsAtMs: null,
            });
            yield* CardRuns.setState(run.id, "queued", "running", { turnId, startedAt: now() }).pipe(withDb);
            run.phase = "running";
            run.threadId = threadId;
            run.turnId = turnId;
            turnIndex.set(turnId, run.id);
            if (inReview) yield* placeCard(card.value, "in_progress", 0).pipe(withDb);
            yield* logRun(run.id, "running");
          }),
        );
        yield* changed(projectId);
      });

    const turnEnded = (activity: Extract<Parameters<typeof onActivity>[0], { type: "turn-ended" }>) =>
      Effect.gen(function* () {
        const runId = turnIndex.get(activity.turnId);
        const run = runId === undefined ? undefined : runs.get(runId);
        if (run === undefined) {
          // Not a card run's turn (or already settled): the thread is idle again, which may
          // free a queued run of that card, and a card's badge may change.
          const card = yield* Cards.byThread(activity.threadId).pipe(withDb);
          if (Option.isSome(card)) yield* changed(card.value.projectId);
          return;
        }
        // Shutdown: boot recovery settles the run as interrupted.
        if (activity.outcome === "interrupted" && activity.interruptReason === "app-restart") return;
        yield* withProject(
          run.projectId,
          Effect.gen(function* () {
            if (runs.get(run.id) !== run || run.turnId !== activity.turnId || run.phase !== "running") return;
            const endedAt = now();
            if (activity.outcome === "completed") {
              const ok = yield* CardRuns.setState(run.id, "running", "completed", { endedAt }).pipe(withDb);
              if (ok) {
                const card = yield* Cards.get(run.cardId).pipe(withDb);
                if (Option.isSome(card)) {
                  yield* placeCard(card.value, "review", 0).pipe(withDb);
                  if (card.value.attention !== null) yield* Cards.setAttention(run.cardId, null, null).pipe(withDb);
                }
                yield* logRun(run.id, "completed");
              }
            } else if (activity.outcome === "failed") {
              const message = activity.message ?? GENERIC_START_FAILURE;
              const ok = yield* CardRuns.setState(run.id, "running", "failed", { error: message, endedAt }).pipe(withDb);
              if (ok) {
                yield* Cards.setAttention(run.cardId, "failed", message).pipe(withDb);
                yield* logRun(run.id, "failed");
              }
            } else {
              const ok = yield* CardRuns.setState(run.id, "running", "interrupted", {
                error: USER_INTERRUPT_REASON,
                endedAt,
              }).pipe(withDb);
              if (ok) {
                yield* Cards.setAttention(run.cardId, "interrupted", null).pipe(withDb);
                yield* logRun(run.id, "interrupted");
              }
            }
            yield* forget(run);
          }),
        );
        yield* changed(run.projectId);
      });

    const onActivity = (activity: Stream.Success<typeof chat.activity>) =>
      Effect.gen(function* () {
        if (activity.type === "turn-started") {
          if (activity.origin === "owner") yield* ownerTurnStarted(activity.threadId, activity.turnId);
          return;
        }
        yield* turnEnded(activity);
        // A slot or a thread was freed.
        yield* promote;
      }).pipe(Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause) : log("card activity failed (database)"))));

    yield* Effect.forkScoped(Stream.runForEach(chat.activity, onActivity));

    return KanbanEngine.of({
      withProject,
      changed,
      subscribe: PubSub.subscribe(signals),
      liveRunOf,
      usedSlots,
      maxRunning: () => maxRunning,
      missingOf: (cardId) => missing.get(cardId),
      setMissing: (cardId, state) => {
        if (state === null) missing.delete(cardId);
        else missing.set(cardId, state);
      },
      move,
      undo,
      resume,
      stop,
      setMaxRunning,
      stats: () => {
        let pending = 0;
        let queued = 0;
        let running = 0;
        for (const run of runs.values()) {
          if (run.phase === "window") pending += 1;
          else if (run.phase === "queued") queued += 1;
          else running += 1;
        }
        return { timers: undoFibers.size, pending, queued, running };
      },
    });
  }),
);
