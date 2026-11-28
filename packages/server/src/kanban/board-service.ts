import { randomUUID } from "node:crypto";
import {
  AttachmentRejected,
  type AgentId,
  BOARD_CARDS_MAX,
  BOARD_EMIT_COALESCE_MS,
  type Board,
  type BoardCard,
  type BoardColumn,
  type CardBadge,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_IMAGES_MAX,
  CARD_RUNS_SHOWN,
  CARD_TITLE_MAX,
  CardBusy,
  type CardDetail,
  CardInvalid,
  CardLocked,
  CardNotFound,
  DEFAULT_MODEL_ID,
  NotFound,
  type PermissionMode,
  type RemoveWorktreeResult,
  type Timing,
  WorktreeError,
  type WorktreeState,
} from "@aftermath/contracts";
import { Context, Duration, Effect, Layer, Option, PubSub, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { makeTimingRing, ThreadHub } from "../chat/hub.js";
import * as Attachments from "../db/attachments.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import type { CardRow } from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Worktrees from "../db/worktrees.js";
import type { WorktreeRow } from "../db/worktrees.js";
import { removeWorktree, worktreeStatus } from "../git/worktree.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { ALL_PROJECTS, KanbanEngine, type LiveRun, placeCard } from "./engine.js";
import { needsRebalance, rankAt } from "./ranks.js";

/*
 * The board's CRUD and read side. Every mutation of a project's cards runs under the project
 * lock the engine shares, so a create, an edit or a delete never interleaves with a run
 * transition. A snapshot is two indexed queries (cards, worktrees) plus image counts and the
 * engine's in-memory run view. Logs carry ids and reason tags only.
 */

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/** One pending wake-up is all a watcher needs: the snapshot that follows reads current state. */
const WAKE_CAPACITY = 1;
const DEFAULT_PERMISSION_MODE: PermissionMode = "auto";

const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8");

export interface BoardServiceShape {
  readonly snapshot: (projectId: string) => Effect.Effect<Board, NotFound>;
  readonly watch: (projectId: string) => Stream.Stream<Board, NotFound>;
  readonly cardView: (cardId: string) => Effect.Effect<BoardCard, CardNotFound>;
  readonly detail: (cardId: string) => Effect.Effect<CardDetail, CardNotFound>;
  readonly create: (p: {
    readonly projectId: string;
    readonly column: "backlog" | "todo";
    readonly title: string;
    readonly description?: string;
    readonly agent?: AgentId;
    readonly model?: string;
    readonly permissionMode?: PermissionMode;
  }) => Effect.Effect<BoardCard, NotFound | CardInvalid>;
  readonly update: (p: {
    readonly cardId: string;
    readonly title?: string;
    readonly description?: string;
    readonly permissionMode?: PermissionMode;
    readonly agent?: AgentId;
    readonly model?: string;
  }) => Effect.Effect<CardDetail, CardNotFound | CardLocked | CardInvalid>;
  readonly remove: (cardId: string) => Effect.Effect<void, CardNotFound | CardBusy>;
  readonly addImage: (
    cardId: string,
    attachmentId: string,
  ) => Effect.Effect<CardDetail, CardNotFound | CardInvalid | AttachmentRejected>;
  readonly removeImage: (
    cardId: string,
    attachmentId: string,
  ) => Effect.Effect<CardDetail, CardNotFound | AttachmentRejected>;
  readonly removeWorktree: (p: {
    readonly cardId: string;
    readonly force: boolean;
    readonly deleteBranch: boolean;
  }) => Effect.Effect<RemoveWorktreeResult, CardNotFound | WorktreeError>;
  readonly recreateWorktree: (cardId: string) => Effect.Effect<CardDetail, CardNotFound | WorktreeError>;
  /** Diagnostics: open `watch` streams and the snapshot build-and-encode time. */
  readonly stats: () => { readonly watchers: number; readonly snapshot: Timing };
}

export class BoardService extends Context.Service<BoardService, BoardServiceShape>()(
  "aftermath/BoardService",
) {}

export const boardServiceLayer = Layer.effect(
  BoardService,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const engine = yield* KanbanEngine;
    const chat = yield* ChatService;
    const hub = yield* ThreadHub;
    const registry = yield* AgentRegistry;
    const terminals = yield* TerminalService;
    const snapshotTiming = makeTimingRing();
    let watchers = 0;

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

    const badgeOf = (card: CardRow, live: LiveRun | undefined): CardBadge | null => {
      if (live !== undefined) {
        if (live.phase === "window") return live.reserved ? "starting" : "queued";
        if (live.phase === "queued") return "queued";
        if (live.phase === "starting" || live.turnId === null) return "starting";
      }
      // A turn in flight (a card run, or the owner chatting in the card's thread).
      if (card.threadId !== null) {
        const status = hub.status(card.threadId);
        if (status === "awaiting-approval") return "needs-approval";
        if (status === "running") return "running";
      }
      if (live !== undefined) return "running";
      if (engine.unsavedEndOf(card.id) !== undefined) return "failed";
      return card.attention;
    };

    const worktreeStateOf = (card: CardRow, worktree: WorktreeRow | undefined): WorktreeState => {
      if (worktree === undefined) return "none";
      // A start or Recreate that found the folder gone (or a stale folder in the way) wins, so
      // Recreate is offered even for a removed worktree.
      const missingState = engine.missingOf(card.id);
      if (missingState !== undefined) return missingState;
      return worktree.state === "removed" ? "removed" : "active";
    };

    const toBoardCard = (
      card: CardRow,
      worktree: WorktreeRow | undefined,
      imageCount: number,
      queuePosition: number | null,
      nowMs: number,
    ): BoardCard => {
      const live = engine.liveRunOf(card.id);
      const badge = badgeOf(card, live);
      const inWindow = live !== undefined && live.phase === "window" && live.startsAtMs !== null;
      return {
        id: card.id,
        projectId: card.projectId,
        column: card.column,
        rank: card.rank,
        title: card.title,
        agent: card.agent,
        model: card.model,
        permissionMode: card.permissionMode,
        threadId: card.threadId,
        branch: worktree?.branch ?? null,
        worktree: worktreeStateOf(card, worktree),
        badge,
        queuePosition: badge === "queued" ? queuePosition : null,
        undoRunId: inWindow ? live.id : null,
        undoRemainingMs: inWindow ? Math.max(0, Math.round((live.startsAtMs ?? nowMs) - nowMs)) : null,
        imageCount,
        updatedAt: card.updatedAt,
      };
    };

    /** 1-based positions of the queued cards of a project, in In Progress order. */
    const queuePositions = (cards: ReadonlyArray<CardRow>) => {
      const positions = new Map<string, number>();
      let n = 0;
      for (const card of cards) {
        if (card.column !== "in_progress") continue;
        if (badgeOf(card, engine.liveRunOf(card.id)) !== "queued") continue;
        n += 1;
        positions.set(card.id, n);
      }
      return positions;
    };

    const requireProject = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.flatMap((p) =>
          Option.isNone(p) ? Effect.fail(new NotFound({ what: "project", id: projectId })) : Effect.void,
        ),
      );

    const buildBoard = (projectId: string) =>
      Effect.gen(function* () {
        const cards = yield* Cards.listByProject(projectId).pipe(withDb);
        const worktrees = yield* Worktrees.listByProject(projectId).pipe(withDb);
        const counts = yield* Cards.imageCounts(projectId).pipe(withDb);
        const byCard = new Map<string, WorktreeRow>();
        for (const w of worktrees) if (w.cardId !== null) byCard.set(w.cardId, w);
        const positions = queuePositions(cards);
        const nowMs = Date.now();
        const board: Board = {
          projectId,
          maxRunning: engine.maxRunning(),
          runningAll: engine.usedSlots(),
          cards: cards.map((c) =>
            toBoardCard(c, byCard.get(c.id), counts.get(c.id) ?? 0, positions.get(c.id) ?? null, nowMs),
          ),
        };
        return board;
      });

    /** Build plus encode, timed into `board.snapshot`; the encoding is what the change check compares. */
    const timedBoard = (projectId: string) =>
      Effect.gen(function* () {
        const started = performance.now();
        const board = yield* buildBoard(projectId);
        const encoded = JSON.stringify(board);
        snapshotTiming.record(performance.now() - started);
        return { board, encoded };
      });

    const snapshot: BoardServiceShape["snapshot"] = (projectId) =>
      requireProject(projectId).pipe(Effect.andThen(timedBoard(projectId)), Effect.map((b) => b.board));

    const watch: BoardServiceShape["watch"] = (projectId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* requireProject(projectId);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              watchers += 1;
            }),
            () =>
              Effect.sync(() => {
                watchers -= 1;
              }),
          );
          // Subscribed before the first read: a change during it is never lost.
          const wake = yield* PubSub.sliding<void>(WAKE_CAPACITY);
          yield* Effect.addFinalizer(() => PubSub.shutdown(wake));
          const woken = yield* PubSub.subscribe(wake);
          const signals = yield* engine.subscribe;
          const poke = PubSub.publish(wake, undefined).pipe(Effect.asVoid);
          yield* Effect.forkScoped(
            Stream.fromSubscription(signals).pipe(
              Stream.runForEach((p) => (p === projectId || p === ALL_PROJECTS ? poke : Effect.void)),
            ),
          );
          // A thread status flip (running / needs-approval / idle) changes a card's badge.
          yield* Effect.forkScoped(
            hub.watchWorkspace(Effect.void).pipe(Stream.drop(1), Stream.runForEach(() => poke)),
          );
          let last = "";
          const emitIfChanged = (built: { board: Board; encoded: string }) =>
            Effect.sync(() => {
              if (built.encoded === last) return Option.none<Board>();
              last = built.encoded;
              return Option.some(built.board);
            });
          // Trailing edge: a change waits `BOARD_EMIT_COALESCE_MS` for more, then one snapshot
          // covers them all. An unchanged snapshot is not sent (no frames while idle).
          const sample = PubSub.take(woken).pipe(
            Effect.andThen(Effect.sleep(Duration.millis(BOARD_EMIT_COALESCE_MS))),
            Effect.andThen(PubSub.takeUpTo(woken, WAKE_CAPACITY)),
            Effect.andThen(timedBoard(projectId)),
            Effect.flatMap(emitIfChanged),
          );
          return Stream.concat(
            Stream.fromEffect(timedBoard(projectId).pipe(Effect.flatMap(emitIfChanged))),
            Stream.fromEffectRepeat(sample),
          ).pipe(
            Stream.filter(Option.isSome),
            Stream.map((b) => b.value),
          );
        }),
      );

    const cardView: BoardServiceShape["cardView"] = (cardId) =>
      Effect.gen(function* () {
        const card = yield* getCard(cardId);
        const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
        const images = yield* Cards.images(cardId).pipe(withDb);
        const cards = yield* Cards.listByProject(card.projectId).pipe(withDb);
        const position = queuePositions(cards).get(cardId) ?? null;
        return toBoardCard(card, Option.getOrUndefined(worktree), images.length, position, Date.now());
      });

    /**
     * The drawer re-checks an active worktree on disk (M4): `missing` lives in memory only, so
     * after a relaunch a folder deleted by hand would otherwise show `active` with no Recreate.
     */
    const refreshMissing = (cardId: string) =>
      Effect.gen(function* () {
        const card = yield* Cards.get(cardId).pipe(withDb);
        const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
        if (Option.isNone(card) || Option.isNone(worktree) || worktree.value.state !== "active") return;
        const project = yield* Projects.get(card.value.projectId).pipe(withDb);
        if (Option.isNone(project)) return;
        const status = yield* worktreeStatus(project.value.path, worktree.value.path, worktree.value.branch);
        const next = status === "active" ? undefined : status === "branch-missing" ? status : "missing";
        if (engine.missingOf(cardId) === next) return;
        engine.setMissing(cardId, next ?? null);
        yield* engine.changed(card.value.projectId);
      }).pipe(Effect.catch(() => Effect.void));

    const detail: BoardServiceShape["detail"] = (cardId) =>
      Effect.gen(function* () {
        yield* refreshMissing(cardId);
        const view = yield* cardView(cardId);
        const card = yield* getCard(cardId);
        const images = yield* Cards.images(cardId).pipe(withDb);
        const worktree = Option.getOrUndefined(yield* Worktrees.byCard(cardId).pipe(withDb));
        const runs = yield* CardRuns.listForCard(cardId, CARD_RUNS_SHOWN).pipe(withDb);
        const lastStarted = yield* CardRuns.latestStarted(cardId).pipe(withDb);
        const result: CardDetail = {
          card: view,
          description: card.description,
          images,
          worktree:
            worktree === undefined
              ? null
              : {
                  branch: worktree.branch,
                  path: worktree.path,
                  baseRef: worktree.baseRef,
                  baseSha: worktree.baseSha,
                  baseDirty: worktree.baseDirty,
                  state: worktreeStateOf(card, worktree),
                },
          runs: runs.map((r) => ({
            id: r.id,
            seq: r.seq,
            kind: r.kind,
            state: r.state,
            turnId: r.turnId,
            error: r.error,
            requestedAt: r.requestedAt,
            startedAt: r.startedAt,
            endedAt: r.endedAt,
          })),
          lastError: card.lastError,
          editedSinceLastRun: Option.isSome(lastStarted) && lastStarted.value.contentRev !== card.contentRev,
        };
        return result;
      });

    const validTitle = (raw: string) => {
      const title = raw.trim();
      return title.length === 0 || title.length > CARD_TITLE_MAX
        ? Effect.fail(new CardInvalid({ reason: "title" }))
        : Effect.succeed(title);
    };
    const validDescription = (description: string) =>
      utf8Bytes(description) > CARD_DESCRIPTION_MAX_BYTES
        ? Effect.fail(new CardInvalid({ reason: "description-too-large" }))
        : Effect.succeed(description);

    const create: BoardServiceShape["create"] = (p) =>
      engine.withProject(
        p.projectId,
        Effect.gen(function* () {
          yield* requireProject(p.projectId);
          const title = yield* validTitle(p.title);
          const description = yield* validDescription(p.description ?? "");
          if ((yield* Cards.countByProject(p.projectId).pipe(withDb)) >= BOARD_CARDS_MAX) {
            return yield* Effect.fail(new CardInvalid({ reason: "too-many-cards" }));
          }
          const agent = p.agent ?? registry.list()[0]?.id ?? "claude";
          const model = p.model ?? DEFAULT_MODEL_ID;
          if (!registry.get(agent).info.models.some((m) => m.id === model)) {
            return yield* Effect.fail(new NotFound({ what: "model", id: model }));
          }
          const column: BoardColumn = p.column;
          const ranks = yield* Cards.neighbours(p.projectId, column).pipe(withDb);
          const rank = rankAt(ranks, 0);
          const card = yield* Cards.insert({
            id: randomUUID(),
            projectId: p.projectId,
            column,
            rank,
            title,
            description,
            agent,
            model,
            permissionMode: p.permissionMode ?? DEFAULT_PERMISSION_MODE,
          }).pipe(withDb, Effect.orDie);
          if (needsRebalance(rank)) yield* placeCard(card, column, 0).pipe(withDb);
          return card.id;
        }),
      ).pipe(
        Effect.tap(() => engine.changed(p.projectId)),
        Effect.flatMap((id) => cardView(id).pipe(Effect.orDie)),
      );

    const update: BoardServiceShape["update"] = (p) =>
      Effect.gen(function* () {
        const first = yield* getCard(p.cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(p.cardId);
            const title = p.title === undefined ? undefined : yield* validTitle(p.title);
            const description = p.description === undefined ? undefined : yield* validDescription(p.description);
            // The thread's agent and model are fixed for its life.
            if (card.threadId !== null) {
              if (p.agent !== undefined && p.agent !== card.agent) {
                return yield* Effect.fail(new CardLocked({ field: "agent" }));
              }
              if (p.model !== undefined && p.model !== card.model) {
                return yield* Effect.fail(new CardLocked({ field: "model" }));
              }
            }
            yield* Cards.update(card.id, {
              ...(title === undefined ? {} : { title }),
              ...(description === undefined ? {} : { description }),
              ...(p.agent === undefined ? {} : { agent: p.agent }),
              ...(p.model === undefined ? {} : { model: p.model }),
              ...(p.permissionMode === undefined ? {} : { permissionMode: p.permissionMode }),
            }).pipe(withDb);
            if (p.permissionMode !== undefined && card.threadId !== null) {
              yield* chat.setPermissionMode(card.threadId, p.permissionMode).pipe(Effect.catch(() => Effect.void));
            }
          }),
        );
        yield* engine.changed(first.projectId);
        return yield* detail(p.cardId);
      });

    const remove: BoardServiceShape["remove"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            yield* getCard(cardId);
            const live = engine.liveRunOf(cardId);
            if (live !== undefined) {
              return yield* Effect.fail(
                new CardBusy({
                  reason:
                    live.phase === "running" ? "running" : live.phase === "queued" ? "queued" : "starting",
                }),
              );
            }
            // The thread and the worktree survive (their card link becomes NULL).
            yield* Cards.remove(cardId).pipe(withDb);
            engine.setMissing(cardId, null);
          }),
        );
        yield* engine.changed(first.projectId);
      });

    const addImage: BoardServiceShape["addImage"] = (cardId, attachmentId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            yield* getCard(cardId);
            const images = yield* Cards.images(cardId).pipe(withDb);
            if (images.some((i) => i.id === attachmentId)) return;
            if (images.length >= CARD_IMAGES_MAX) {
              return yield* Effect.fail(new CardInvalid({ reason: "too-many-images" }));
            }
            if (yield* Cards.addImage(cardId, attachmentId).pipe(withDb)) return;
            const row = yield* Attachments.get(attachmentId).pipe(withDb);
            const reason = Option.isSome(row) && row.value.threadId !== null ? "already-sent" : "unknown";
            return yield* Effect.fail(new AttachmentRejected({ reason, attachmentId, kind: null }));
          }),
        );
        yield* engine.changed(first.projectId);
        return yield* detail(cardId);
      });

    const removeImage: BoardServiceShape["removeImage"] = (cardId, attachmentId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            yield* getCard(cardId);
            if (yield* Cards.removeImage(cardId, attachmentId).pipe(withDb)) return;
            const linked = (yield* Cards.images(cardId).pipe(withDb)).some((i) => i.id === attachmentId);
            return yield* Effect.fail(
              new AttachmentRejected({ reason: linked ? "already-sent" : "unknown", attachmentId, kind: null }),
            );
          }),
        );
        yield* engine.changed(first.projectId);
        return yield* detail(cardId);
      });

    const projectRoot = (projectId: string) =>
      Projects.get(projectId).pipe(
        withDb,
        Effect.flatMap((p) =>
          Option.isNone(p) ? Effect.fail(new WorktreeError({ reason: "not-git" })) : Effect.succeed(p.value.path),
        ),
      );

    const logWorktreeFailure = (e: WorktreeError) => log(`worktree failed:${e.reason}`);

    /** A card's worktree is never removed while its agent runs (a run, or the owner's turn). */
    const busy = (card: CardRow) =>
      engine.liveRunOf(card.id) !== undefined || (card.threadId !== null && hub.status(card.threadId) !== "idle");

    const removeWorktree_: BoardServiceShape["removeWorktree"] = ({ cardId, force, deleteBranch }) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        const result = yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            if (card.column !== "done") return yield* Effect.fail(new WorktreeError({ reason: "not-in-done" }));
            if (busy(card)) return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            // A shell in the folder would survive the removal and could recreate files there,
            // leaving a stale folder that blocks every later re-attach.
            if (card.threadId !== null) {
              const open = yield* terminals.list;
              if (open.some((t) => t.threadId === card.threadId)) {
                return yield* Effect.fail(new WorktreeError({ reason: "terminal-open" }));
              }
            }
            const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
            if (Option.isNone(worktree) || worktree.value.state !== "active") {
              return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            }
            const w = worktree.value;
            const root = yield* projectRoot(card.projectId);
            // Marked removed BEFORE git runs: an owner turn racing the removal (SendMessage takes
            // no board lock) then fails "Worktree folder is missing" instead of starting in a
            // folder being deleted. Rolled back when git refuses or fails.
            yield* Worktrees.markRemoved(w.id).pipe(withDb);
            // Re-checked after the mark, right before git: a turn or a terminal that started in
            // the gap rolls the mark back. From here on both are refused (a turn fails "Worktree
            // folder is missing", `OpenTerminal` fails `cwd-missing` on a removed worktree).
            const terminalNow = card.threadId !== null && (yield* terminals.list).some((t) => t.threadId === card.threadId);
            if (busy(card) || terminalNow) {
              yield* Worktrees.markActive(w.id).pipe(withDb);
              return yield* Effect.fail(new WorktreeError({ reason: terminalNow ? "terminal-open" : "running" }));
            }
            const removed = yield* removeWorktree(root, w.path, w.branch, { force, deleteBranch }).pipe(
              Effect.onError(() => Worktrees.markActive(w.id).pipe(withDb, Effect.catchCause(() => Effect.void))),
            );
            if (removed.removed) {
              engine.setMissing(cardId, null);
              yield* log("worktree removed");
            } else {
              yield* Worktrees.markActive(w.id).pipe(withDb);
            }
            return removed;
          }).pipe(Effect.tapError((e) => (e._tag === "WorktreeError" ? logWorktreeFailure(e) : Effect.void))),
        );
        yield* engine.changed(first.projectId);
        return result;
      });

    const recreateWorktree: BoardServiceShape["recreateWorktree"] = (cardId) =>
      Effect.gen(function* () {
        const first = yield* getCard(cardId);
        yield* engine.withProject(
          first.projectId,
          Effect.gen(function* () {
            const card = yield* getCard(cardId);
            if (engine.liveRunOf(cardId) !== undefined) {
              return yield* Effect.fail(new WorktreeError({ reason: "running" }));
            }
            const worktree = yield* Worktrees.byCard(cardId).pipe(withDb);
            if (Option.isNone(worktree)) return yield* Effect.fail(new WorktreeError({ reason: "worktree-missing" }));
            const w = worktree.value;
            const root = yield* projectRoot(card.projectId);
            const status = yield* worktreeStatus(root, w.path, w.branch);
            if (status === "branch-missing") {
              engine.setMissing(cardId, "branch-missing");
              return yield* Effect.fail(new WorktreeError({ reason: "branch-missing" }));
            }
            if (status === "locked-initializing") {
              // git's own lock from a killed add: only the owner may unlock or prune it.
              engine.setMissing(cardId, "missing");
              return yield* Effect.fail(new WorktreeError({ reason: "git-error" }));
            }
            if (status === "missing") {
              engine.setMissing(cardId, "missing");
              // `stale-folder` when something sits at the path: the owner moves it, then retries.
              yield* engine.reattachWorktree(root, w);
            } else if (w.state === "removed") {
              yield* Worktrees.markActive(w.id).pipe(withDb);
            }
            engine.setMissing(cardId, null);
          }).pipe(Effect.tapError((e) => (e._tag === "WorktreeError" ? logWorktreeFailure(e) : Effect.void))),
        ).pipe(Effect.ensuring(engine.changed(first.projectId)));
        return yield* detail(cardId);
      });

    return BoardService.of({
      snapshot,
      watch,
      cardView,
      detail,
      create,
      update,
      remove,
      addImage,
      removeImage,
      removeWorktree: removeWorktree_,
      recreateWorktree,
      stats: () => ({ watchers, snapshot: snapshotTiming.timing() }),
    });
  }),
);
