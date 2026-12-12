import { BoardSharingFailed, BoardSharingRpcs, remoteKey, type SharedBoard } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { originUrl } from "../git/remote.js";
import {
  BOARD_KEPT_LOCAL_KEY_PREFIX,
  BOARD_SHARED_KEY_PREFIX,
  boardSharingOf,
  parseJoined,
  parseKeptLocal,
  withKeptLocal,
} from "../kanban/board-sharing.js";
import { projectKey } from "../kanban/e2e-config.js";

/**
 * Shared-board RPCs (UI v2, Goal 5: "Join a shared board from the repo"). The project's `origin`
 * is normalized (`remoteKey`) and looked up among the account's organizations' boards at the
 * Worker; the owner's choice (joined, or kept local) is stored in `settings`. A join leaves every
 * card where it is: the local cards come along. Logs carry the RPC name only, never a URL, a name
 * or an id.
 */

const failed = (rpc: string, reason: "db" | "not-found" | "no-offer") =>
  Effect.sync(() => {
    if (reason === "db") console.error(`[server] board sharing: ${rpc} failed (db)`);
  }).pipe(Effect.andThen(Effect.fail(new BoardSharingFailed({ reason }))));

const boundary =
  (rpc: string) =>
  <A, R>(effect: Effect.Effect<A, BoardSharingFailed, R>): Effect.Effect<A, BoardSharingFailed, R> =>
    effect.pipe(Effect.catchDefect(() => failed(rpc, "db")));

export const boardSharingHandlersLayer = BoardSharingRpcs.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const auth = yield* AuthService;
    const provide = Effect.provideService(SqlClient.SqlClient, sql);

    /** The project's path, or the typed `not-found`. */
    const projectPath = (rpc: string, projectId: string) =>
      Projects.get(projectId).pipe(
        Effect.flatMap((row) => (Option.isSome(row) ? Effect.succeed(row.value.path) : failed(rpc, "not-found"))),
      );

    /** The organizations' boards for the project's remote; undefined when there is no remote or no answer. */
    const boardsFor = (path: string): Effect.Effect<readonly SharedBoard[] | undefined> =>
      originUrl(path).pipe(
        Effect.flatMap((url) => {
          const key = url === null ? null : remoteKey(url);
          return key === null ? Effect.succeed(undefined) : auth.sharedBoards(key);
        }),
      );

    const stored = (projectId: string) =>
      Effect.all({
        joined: Settings.get(projectKey(BOARD_SHARED_KEY_PREFIX, projectId)).pipe(Effect.map(parseJoined)),
        kept: Settings.get(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId)).pipe(Effect.map(parseKeptLocal)),
      });

    const sharing = (rpc: string, projectId: string) =>
      Effect.gen(function* () {
        const path = yield* projectPath(rpc, projectId);
        const { joined, kept } = yield* stored(projectId);
        // Joined: no lookup (the board is the organization's now).
        const boards = joined === null ? yield* boardsFor(path) : undefined;
        return boardSharingOf(joined, kept, boards);
      });

    return {
      GetBoardSharing: ({ projectId }) => sharing("GetBoardSharing", projectId).pipe(provide, boundary("GetBoardSharing")),
      JoinSharedBoard: ({ projectId, boardId }) =>
        Effect.gen(function* () {
          const path = yield* projectPath("JoinSharedBoard", projectId);
          const { joined } = yield* stored(projectId);
          if (joined?.boardId === boardId) return boardSharingOf(joined, [], undefined);
          // Only a board the account's organization shares for this repo right now.
          const board = (yield* boardsFor(path))?.find((b) => b.boardId === boardId);
          if (board === undefined) return yield* failed("JoinSharedBoard", "no-offer");
          yield* Settings.set(projectKey(BOARD_SHARED_KEY_PREFIX, projectId), JSON.stringify(board));
          yield* Settings.remove(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId));
          return boardSharingOf(board, [], undefined);
        }).pipe(provide, boundary("JoinSharedBoard")),
      KeepBoardLocal: ({ projectId, boardId }) =>
        Effect.gen(function* () {
          yield* projectPath("KeepBoardLocal", projectId);
          const { kept } = yield* stored(projectId);
          yield* Settings.set(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId), JSON.stringify(withKeptLocal(kept, boardId)));
          return yield* sharing("KeepBoardLocal", projectId);
        }).pipe(provide, boundary("KeepBoardLocal")),
    };
  }),
);
