import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import type { MoveArtifactMark, MoveAway, MovePeer, MoveThreadNow, MoveViewState, ThreadMoveState, ThreadMoveView } from "@aftermath/contracts";
import { waitingWords } from "../chat/waiting.js";
import type { Pause } from "./queued-messages.js";

/*
 * Thread move (migration 0048): one row per move and side (`out` on the source, `in` on the
 * target), with its progress; and the move columns on `threads`.
 */

export type MoveDirection = "out" | "in";
export type MoveMode = "pull" | "push";

/** Source: `moving` (frozen, staging kept), `committed` (moved, worktree pending), `done`, `aborted`. */
export type OutState = "moving" | "committed" | "done" | "aborted";
/** Target: `fetching`, `imported` (arriving), `committed`, `failed`, `aborted`. */
export type InState = "fetching" | "imported" | "committed" | "failed" | "aborted";

export interface MoveRow {
  readonly moveId: string;
  readonly direction: MoveDirection;
  readonly mode: MoveMode;
  readonly threadId: string | null;
  readonly sourceThreadId: string | null;
  /** Source: the tree's thread ids (JSON), known from the claim, before the manifest exists. */
  readonly threadIds: string | null;
  /** Source: the thread the target made (from its commit). */
  readonly peerThreadId: string | null;
  readonly title: string;
  readonly peerName: string;
  readonly peerHostId: string | null;
  readonly state: string;
  readonly bytesDone: number;
  readonly bytesTotal: number;
  readonly error: string | null;
  /** The manifest as JSON (both sides keep it: the source answers it again, the target resumes from it). */
  readonly manifest: string | null;
  /** Target: what the import made (JSON `ImportedIds`), for a rollback. */
  readonly imported: string | null;
  readonly resumed: boolean;
  readonly worktreeRemoved: boolean;
  /** Source (0050): the worktree the bundle took, removed after "resumed" even if its thread went. */
  readonly worktreeId: string | null;
  /** Source (0050): an aborted push whose target has not yet confirmed the abort (retried). */
  readonly peerAbort: boolean;
  /** 0107: what the thread goes on with (`MoveStart` on the source, the manifest's `start` on the target). */
  readonly start: string | null;
  /** 0107, source: followed on the machine it went to; what it does there (`AwayRow`). */
  readonly follow: boolean;
  readonly away: string | null;
  /** 0107, source: brought back once it is done there. */
  readonly home: boolean;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** What a push from here still has to say or do about the thread's own turn (`start`, JSON). */
export interface MoveStart {
  /** The first message of a thread made to run there. */
  readonly first?: { readonly text: string; readonly attachments: ReadonlyArray<string> };
  /** It was working: its step ends first. `stopped` once known: whether a turn was cut for the move. */
  readonly running?: boolean;
  readonly stopped?: boolean;
  /** What a cut turn is sent again when its agent had not read the message yet; absent: it goes on. */
  readonly say?: string;
  /** What held the queue back before the move. */
  readonly pause?: Pause;
  /** The queued messages that went along; ones queued later did not. */
  readonly queued?: ReadonlyArray<string>;
}
export const startOf = (r: Pick<MoveRow, "start">): MoveStart | null => {
  try {
    return r.start === null ? null : (JSON.parse(r.start) as MoveStart);
  } catch {
    return null;
  }
};

/** `away` as stored: the view plus how far this machine's copy of the conversation is. */
export interface AwayRow extends MoveAway {
  readonly seq: number;
  /** Its settings, queue and jobs there as last seen, with what was set here and has gone there. */
  readonly thread?: MoveThreadNow;
  /** The artifacts both machines had after the last look. */
  readonly artifacts?: ReadonlyArray<MoveArtifactMark>;
}
export const awayOf = (r: Pick<MoveRow, "away">): AwayRow | null => {
  try {
    return r.away === null ? null : (JSON.parse(r.away) as AwayRow);
  } catch {
    return null;
  }
};

const COLUMNS = `move_id AS moveId, direction, mode, thread_id AS threadId, source_thread_id AS sourceThreadId,
  thread_ids AS threadIds, peer_thread_id AS peerThreadId,
  title, peer_name AS peerName, peer_host_id AS peerHostId, state, bytes_done AS bytesDone,
  bytes_total AS bytesTotal, error, manifest, imported, resumed, worktree_removed AS worktreeRemoved,
  worktree_id AS worktreeId, peer_abort AS peerAbort, start, follow, away, home, created_at AS createdAt, updated_at AS updatedAt`;

type Raw = Omit<MoveRow, "resumed" | "worktreeRemoved" | "peerAbort" | "follow" | "home"> & { follow: number; home: number; resumed: number; worktreeRemoved: number; peerAbort: number };
const toRow = (r: Raw): MoveRow => ({ ...r, resumed: r.resumed !== 0, worktreeRemoved: r.worktreeRemoved !== 0, peerAbort: r.peerAbort !== 0, follow: r.follow !== 0, home: r.home !== 0 });

export const insert = (r: {
  readonly moveId: string;
  readonly direction: MoveDirection;
  readonly mode: MoveMode;
  readonly threadId: string | null;
  readonly sourceThreadId: string | null;
  readonly threadIds?: ReadonlyArray<string>;
  readonly title: string;
  readonly peer: MovePeer;
  readonly state: string;
  readonly bytesTotal: number;
  readonly manifest: string | null;
  readonly start?: string | null;
  readonly follow?: boolean;
  readonly home?: boolean;
  readonly now: number;
}) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`INSERT INTO thread_moves (move_id, direction, mode, thread_id, source_thread_id, thread_ids, title, peer_name, peer_host_id,
          state, bytes_total, manifest, start, follow, home, created_at, updated_at)
        VALUES (${r.moveId}, ${r.direction}, ${r.mode}, ${r.threadId}, ${r.sourceThreadId},
          ${r.threadIds === undefined ? null : JSON.stringify(r.threadIds)}, ${r.title}, ${r.peer.name},
          ${r.peer.hostId}, ${r.state}, ${r.bytesTotal}, ${r.manifest}, ${r.start ?? null},
          ${r.follow === true ? 1 : 0}, ${r.home === true ? 1 : 0}, ${r.now}, ${r.now})
        ON CONFLICT (move_id, direction) DO NOTHING`,
  ).pipe(Effect.asVoid, Effect.orDie);

export const get = (moveId: string, direction: MoveDirection) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<Raw>(`SELECT ${COLUMNS} FROM thread_moves WHERE move_id = ? AND direction = ?`, [moveId, direction]),
  ).pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : toRow(rows[0]))),
    Effect.orDie,
  );

export const list = () =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe<Raw>(`SELECT ${COLUMNS} FROM thread_moves ORDER BY created_at DESC LIMIT 200`)).pipe(
    Effect.map((rows) => rows.map(toRow)),
    Effect.orDie,
  );

/** The source's live move of a thread (`moving`), if any. */
export const liveOutOf = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<Raw>(`SELECT ${COLUMNS} FROM thread_moves WHERE direction = 'out' AND thread_id = ? AND state = 'moving'`, [threadId]),
  ).pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : toRow(rows[0]))),
    Effect.orDie,
  );

/** The source's finished move of a thread: where it lives now (`peerHostId`, `peerThreadId`), if it left. */
export const goneOutOf = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<Raw>(`SELECT ${COLUMNS} FROM thread_moves WHERE direction = 'out' AND thread_id = ? AND state IN ('committed', 'done') ORDER BY created_at DESC LIMIT 1`, [threadId]),
  ).pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : toRow(rows[0]))),
    Effect.orDie,
  );

/** The target's move that brought a thread in, if any. */
export const inOf = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.unsafe<Raw>(`SELECT ${COLUMNS} FROM thread_moves WHERE direction = 'in' AND thread_id = ? ORDER BY created_at DESC LIMIT 1`, [threadId]),
  ).pipe(
    Effect.map((rows) => (rows[0] === undefined ? null : toRow(rows[0]))),
    Effect.orDie,
  );

export const update = (
  moveId: string,
  direction: MoveDirection,
  patch: Partial<{
    state: string;
    bytesDone: number;
    bytesTotal: number;
    error: string | null;
    threadId: string | null;
    manifest: string | null;
    imported: string | null;
    resumed: boolean;
    worktreeRemoved: boolean;
    title: string;
    peerThreadId: string | null;
    worktreeId: string | null;
    peerAbort: boolean;
    start: string | null;
    follow: boolean;
    away: string | null;
    home: boolean;
  }>,
  now: number,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const set = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.state !== undefined) set("state", patch.state);
    if (patch.bytesDone !== undefined) set("bytes_done", patch.bytesDone);
    if (patch.bytesTotal !== undefined) set("bytes_total", patch.bytesTotal);
    if (patch.error !== undefined) set("error", patch.error);
    if (patch.threadId !== undefined) set("thread_id", patch.threadId);
    if (patch.manifest !== undefined) set("manifest", patch.manifest);
    if (patch.imported !== undefined) set("imported", patch.imported);
    if (patch.resumed !== undefined) set("resumed", patch.resumed ? 1 : 0);
    if (patch.worktreeRemoved !== undefined) set("worktree_removed", patch.worktreeRemoved ? 1 : 0);
    if (patch.title !== undefined) set("title", patch.title);
    if (patch.peerThreadId !== undefined) set("peer_thread_id", patch.peerThreadId);
    if (patch.worktreeId !== undefined) set("worktree_id", patch.worktreeId);
    if (patch.peerAbort !== undefined) set("peer_abort", patch.peerAbort ? 1 : 0);
    if (patch.start !== undefined) set("start", patch.start);
    if (patch.follow !== undefined) set("follow", patch.follow ? 1 : 0);
    if (patch.away !== undefined) set("away", patch.away);
    if (patch.home !== undefined) set("home", patch.home ? 1 : 0);
    set("updated_at", now);
    return sql.unsafe(`UPDATE thread_moves SET ${sets.join(", ")} WHERE move_id = ? AND direction = ?`, [...params, moveId, direction]);
  }).pipe(Effect.asVoid, Effect.orDie);

/** The threads on `hostId` no longer come back by themselves. */
export const stayOn = (hostId: string, now: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE thread_moves SET home = 0, updated_at = ${now} WHERE direction = 'out' AND peer_host_id = ${hostId} AND home = 1`).pipe(Effect.asVoid, Effect.orDie);

/** Sets a thread's move state and peer (null state clears both). */
export const setThreadMove = (threadId: string, state: ThreadMoveState | null, peer: MovePeer | null) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql`UPDATE threads SET move_state = ${state}, moved_to = ${state === null || peer === null ? null : JSON.stringify(peer)}
        WHERE id = ${threadId}`,
  ).pipe(Effect.asVoid, Effect.orDie);

export const threadMoveState = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ moveState: string | null }>`SELECT move_state AS moveState FROM threads WHERE id = ${threadId}`).pipe(
    Effect.map((rows) => rows[0]?.moveState ?? null),
    Effect.orDie,
  );

/**
 * Threads frozen by a move in progress (`moving` on the source, `arriving` on the target): the
 * board leaves their cards alone (no dispatch, move or merge) until the move ends.
 */
export const frozenThreadIds = () =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql<{ id: string }>`SELECT id FROM threads WHERE move_state IN ('moving', 'arriving')`).pipe(
    Effect.map((rows) => new Set(rows.map((r) => r.id))),
    Effect.orDie,
  );

/** Whether a move in progress freezes the thread (see `frozenThreadIds`). */
export const isFrozen = (threadId: string | null) =>
  threadId === null ? Effect.succeed(false) : threadMoveState(threadId).pipe(Effect.map((s) => s === "moving" || s === "arriving"));

export const setAgentNote =(threadId: string, note: string | null) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql`UPDATE threads SET agent_note = ${note} WHERE id = ${threadId}`).pipe(Effect.asVoid, Effect.orDie);

/** The one-time note, cleared as it is read (a turn takes it once). */
export const takeAgentNote = (threadId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ note: string | null }>`SELECT agent_note AS note FROM threads WHERE id = ${threadId}`;
        const note = rows[0]?.note ?? null;
        if (note !== null) yield* sql`UPDATE threads SET agent_note = NULL WHERE id = ${threadId}`;
        return note;
      }),
    ),
  ).pipe(Effect.orDie);

const asksOf = ({ asks }: AwayRow): Pick<MoveAway, "asks" | "waiting"> => {
  const first = asks?.[0];
  return asks === undefined ? {} : { asks, ...(first === undefined ? {} : { waiting: { requestId: first.requestId, ...waitingWords(first.toolName, first.input) } }) };
};
const awayView = (r: MoveRow): Pick<ThreadMoveView, "away" | "home"> => {
  const away = r.direction === "out" ? awayOf(r) : null;
  // It was sent working: that is what it does until the first look there.
  const first = away === null && r.follow && r.direction === "out" && (r.state === "committed" || r.state === "done");
  return { ...(first ? { away: { state: "working" as const, line: null } } : away === null ? {} : { away: { state: away.state, line: away.line, ...asksOf(away) } }), ...(r.home ? { home: true } : {}) };
};
const messageOf = (r: MoveRow): Pick<ThreadMoveView, "message"> => {
  const text = r.direction === "out" && r.state === "moving" ? startOf(r)?.first?.text : undefined;
  return text === undefined ? {} : { message: text };
};
/** What the UI shows for a row. */
export const toView = (r: MoveRow): ThreadMoveView => ({
  moveId: r.moveId,
  direction: r.direction,
  threadId: r.threadId,
  sourceThreadId: r.direction === "in" ? r.sourceThreadId : r.threadId,
  title: r.title,
  peer: { name: r.peerName, hostId: r.peerHostId },
  state: viewState(r),
  bytesDone: r.bytesDone,
  bytesTotal: r.bytesTotal,
  error: r.error,
  ...(r.direction === "out" && r.peerThreadId !== null ? { peerThreadId: r.peerThreadId } : {}),
  ...awayView(r),
  ...messageOf(r),
  at: r.createdAt,
});

const viewState = (r: MoveRow): MoveViewState => {
  if (r.direction === "out") {
    const start = r.state === "moving" ? startOf(r) : null;
    if (start?.running === true && start.stopped === undefined) return "finishing";
    // Sent whole: the other machine sets it up, which takes minutes for a big repository.
    if (r.state === "moving") return r.bytesTotal > 0 && r.bytesDone >= r.bytesTotal ? "importing" : r.bytesDone > 0 ? "transferring" : "preparing";
    if (r.state === "aborted") return r.error === null ? "cancelled" : "failed";
    return "done";
  }
  switch (r.state) {
    case "fetching":
      return r.bytesTotal === 0 ? "preparing" : "transferring";
    case "imported":
      return "committing";
    case "committed":
      return "done";
    case "aborted":
      return "cancelled";
    default:
      return "failed";
  }
};
