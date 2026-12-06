import {
  DockLayout,
  DockRpcs,
  GitUndoRefused,
  LAYOUT_ID,
  LAYOUT_MAX_BYTES,
  LAYOUT_VERSION,
  REMOTE_HOST_ID_PATTERN,
  REMOTE_LAYOUT_PREFIX,
  LayoutTooLarge,
  LayoutVersionUnsupported,
  NotFound,
  type ProjectGitStatus,
  type SaveLayoutEnvelope,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { projectHead } from "../chat/git.js";
import * as GitRefMoves from "../db/git-ref-moves.js";
import { projectGitStatus } from "../git/status.js";
import { type RefMoveLog, undoLastMove } from "../git/sync.js";
import { KanbanEngine } from "../kanban/engine.js";
import { getLayout, putLayout } from "../db/layouts.js";
import { workdirFor } from "../workdir.js";
import { dbBoundary } from "./chat.js";

const decodeLayout = Schema.decodeUnknownOption(DockLayout);

/** This Mac's own window (`hostId` absent), or a paired host's window: its layout lives here, on the client. */
const layoutIdOf = (hostId: string | undefined): Effect.Effect<string, NotFound> =>
  hostId === undefined
    ? Effect.succeed(LAYOUT_ID)
    : REMOTE_HOST_ID_PATTERN.test(hostId)
      ? Effect.succeed(`${REMOTE_LAYOUT_PREFIX}${hostId}`)
      : Effect.fail(new NotFound({ what: "host", id: hostId }));

/** A stored row that no longer parses or decodes is treated as absent; its body is never logged. */
const readLayout = (id: string) =>
  Effect.gen(function* () {
    const row = yield* getLayout(id);
    // The version check is the DockLayout schema literal: another version decodes to None.
    if (Option.isNone(row)) return null;
    const decoded = Option.flatMap(
      Option.liftThrowable((body: string): unknown => JSON.parse(body))(row.value.body),
      decodeLayout,
    );
    if (Option.isNone(decoded)) {
      yield* Effect.sync(() => console.error("[server] stored layout unreadable"));
      return null;
    }
    return decoded.value;
  });

/** The saved layout of this Mac's window or of a host's window (`GetLayout`, and the window's own `GetWindowLayout`). */
export const getLayoutFor = (hostId: string | undefined) => layoutIdOf(hostId).pipe(Effect.flatMap(readLayout));

/** Saves it (`SaveLayout`, `SaveWindowLayout`). */
export const saveLayoutFor = (hostId: string | undefined, layout: SaveLayoutEnvelope) =>
  Effect.gen(function* () {
    const id = yield* layoutIdOf(hostId);
    if (layout.version !== LAYOUT_VERSION) {
      return yield* Effect.fail(new LayoutVersionUnsupported({ version: layout.version, supported: LAYOUT_VERSION }));
    }
    const body = JSON.stringify(layout);
    const bytes = Buffer.byteLength(body);
    if (bytes > LAYOUT_MAX_BYTES) {
      return yield* Effect.fail(new LayoutTooLarge({ bytes, max: LAYOUT_MAX_BYTES }));
    }
    yield* putLayout(id, LAYOUT_VERSION, body);
  });

export const dockHandlersLayer = DockRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const withSql = Effect.provideService(SqlClient.SqlClient, sql);
    const engine = yield* KanbanEngine;
    const moves: RefMoveLog = {
      record: (move) => GitRefMoves.record(move).pipe(withSql),
      discard: (id) => GitRefMoves.discard(id).pipe(withSql),
      last: (projectId) => GitRefMoves.last(projectId).pipe(withSql),
    };
    return {
      GetLayout: ({ hostId }: { hostId?: string }) => getLayoutFor(hostId).pipe(withSql, dbBoundary("GetLayout")),
      SaveLayout: ({ layout, hostId }: { layout: SaveLayoutEnvelope; hostId?: string }) =>
        saveLayoutFor(hostId, layout).pipe(withSql, dbBoundary("SaveLayout")),
      // With a thread: that thread's workdir (a card's worktree), else the project root.
      GetProjectHead: ({ projectId, threadId }: { projectId: string; threadId?: string }) =>
        workdirFor(projectId, threadId).pipe(
          Effect.flatMap((workdir) => projectHead(workdir.path)),
          withSql,
          dbBoundary("GetProjectHead"),
        ),
      // Always the project root (the checkout cards branch from); a git failure reads as no-git.
      GetProjectGitStatus: ({ projectId }: { projectId: string }) =>
        workdirFor(projectId).pipe(
          Effect.flatMap((workdir) =>
            projectGitStatus(workdir.path).pipe(
              Effect.catch(() => Effect.succeed<ProjectGitStatus>({ state: "no-git" })),
            ),
          ),
          withSql,
          dbBoundary("GetProjectGitStatus"),
        ),
      // C2 §4 (owner only, by `REMOTE_ACCESS`): under the git lock a card start takes, so a start
      // sees the synced or the restored HEAD, never a half-moved tree.
      UndoLastGitMove: ({ projectId }: { projectId: string }) =>
        workdirFor(projectId).pipe(
          withSql,
          Effect.flatMap((workdir) => engine.withGit(projectId, undoLastMove(projectId, workdir.path, moves))),
          Effect.flatMap((outcome) =>
            outcome.kind === "refused"
              ? Effect.fail(new GitUndoRefused({ reason: outcome.reason }))
              : Effect.logInfo("git undo restored the branch").pipe(Effect.asVoid),
          ),
          // The header's line (and Undo's availability) follows either way.
          Effect.ensuring(engine.refreshGit(projectId)),
          dbBoundary("UndoLastGitMove"),
        ),
      // C2 §5, §6 (owner only): clears the auth pause, fetches, syncs; the header follows.
      FetchProjectNow: ({ projectId }: { projectId: string }) =>
        workdirFor(projectId).pipe(
          withSql,
          Effect.andThen(engine.fetchNow(projectId)),
          dbBoundary("FetchProjectNow"),
        ),
    };
  }),
);
