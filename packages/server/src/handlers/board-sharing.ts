import { BoardSharingFailed, type BoardSharingFailureReason, BoardSharingRpcs, remoteKey, SHARED_BOARD_NAME_MAX, type SharedBoard } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { AuthService } from "../auth/auth-service.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { originUrl } from "../git/remote.js";
import {
  BOARD_KEPT_LOCAL_KEY_PREFIX,
  BOARD_SHARE_OPTIONS_KEY_PREFIX,
  BOARD_SHARED_KEY_PREFIX,
  boardSharingOf,
  currentJoin,
  joinedRow,
  parseJoined,
  parseJoinedAccount,
  parseKeptLocal,
  parseShareOptions,
  sharedBoardFromCreate,
  shareOptionsRow,
  withKeptLocal,
} from "../kanban/board-sharing.js";
import { refusalOf } from "./teams.js";
import { projectKey } from "../kanban/e2e-config.js";

/**
 * Shared-board RPCs (UI v2, Goal 5: "Join a shared board from the repo"). The project's `origin`
 * is normalized (`remoteKey`) and looked up among the account's organizations' boards at the
 * Worker; the owner's choice (joined, or kept local) is stored in `settings`, the join with the
 * account that made it. `ShareBoard` makes the organization's board at the Worker (and the
 * organization first, when it is new), sends the invites and joins it, its options kept here. A join leaves every
 * card where it is: the local cards come along. Logs carry the RPC name only, never a URL, a name
 * or an id.
 */

const failed = (rpc: string, reason: BoardSharingFailureReason, message?: string) =>
  Effect.sync(() => {
    if (reason === "db" || reason === "unavailable") console.error(`[server] board sharing: ${rpc} failed (${reason})`);
  }).pipe(Effect.andThen(Effect.fail(new BoardSharingFailed(message === undefined ? { reason } : { reason, message }))));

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
        joinedRaw: Settings.get(projectKey(BOARD_SHARED_KEY_PREFIX, projectId)),
        kept: Settings.get(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId)).pipe(Effect.map(parseKeptLocal)),
      });

    /** The signed-in Worker account's `sub` (undefined: signed out). */
    const account = auth.connectedAccount.pipe(Effect.map((a) => a?.sub));

    /**
     * The join that holds for the signed-in account, checked against the organizations' boards
     * each read: a join another account made reads as local, and one the lookup no longer lists
     * (left or removed from the team, board deleted) is dropped.
     */
    const resolved = (projectId: string, path: string) =>
      Effect.gen(function* () {
        const { joinedRaw, kept } = yield* stored(projectId);
        const boards = yield* boardsFor(path);
        const now = currentJoin(parseJoined(joinedRaw), parseJoinedAccount(joinedRaw), yield* account, boards);
        if (now.stale) yield* Settings.remove(projectKey(BOARD_SHARED_KEY_PREFIX, projectId));
        return { joined: now.joined, kept, boards };
      });

    const sharing = (rpc: string, projectId: string) =>
      Effect.gen(function* () {
        const path = yield* projectPath(rpc, projectId);
        const { joined, kept, boards } = yield* resolved(projectId, path);
        const options = joined === null ? undefined : parseShareOptions(yield* Settings.get(projectKey(BOARD_SHARE_OPTIONS_KEY_PREFIX, projectId)), joined.boardId);
        return boardSharingOf(joined, kept, boards, options);
      });

    /** One Worker call as the signed-in account: its 2xx answer, or the typed failure. */
    const worker = (method: "GET" | "POST", path: string, body?: unknown) =>
      auth.teamsRequest(method, path, body).pipe(
        Effect.flatMap((answer) => {
          if (answer === undefined) return failed("ShareBoard", "unavailable");
          if (answer.status >= 200 && answer.status < 300) return Effect.succeed(answer.body);
          return failed("ShareBoard", "refused", refusalOf(answer).message);
        }),
      );

    return {
      GetBoardSharing: ({ projectId }) => sharing("GetBoardSharing", projectId).pipe(provide, boundary("GetBoardSharing")),
      JoinSharedBoard: ({ projectId, boardId }) =>
        Effect.gen(function* () {
          const path = yield* projectPath("JoinSharedBoard", projectId);
          const { joined, boards } = yield* resolved(projectId, path);
          if (joined?.boardId === boardId) return boardSharingOf(joined, [], undefined);
          // Only a board the account's organization shares for this repo right now.
          const board = boards?.find((b) => b.boardId === boardId);
          if (board === undefined) return yield* failed("JoinSharedBoard", "no-offer");
          yield* Settings.set(projectKey(BOARD_SHARED_KEY_PREFIX, projectId), joinedRow(board, yield* account));
          yield* Settings.remove(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId));
          return boardSharingOf(board, [], undefined);
        }).pipe(provide, boundary("JoinSharedBoard")),
      ShareBoard: ({ projectId, teamId, newOrgName, invites, options }) =>
        Effect.gen(function* () {
          const row = yield* Projects.get(projectId);
          if (Option.isNone(row)) return yield* failed("ShareBoard", "not-found");
          const me = yield* auth.connectedAccount;
          if (me === undefined) return yield* failed("ShareBoard", "not-signed-in");
          const url = yield* originUrl(row.value.path);
          const remote = url === null ? null : remoteKey(url);
          if (remote === null) return yield* failed("ShareBoard", "no-remote");
          const project = row.value;
          const who = me;
          const repo = remote;
          /** Shares the board to `team`: the Worker's board, the invites, the join and its options here. */
          const shareTo = (team: string) =>
            Effect.gen(function* () {
              const boardName = (project.name.trim() === "" ? repo.split("/").at(-1)! : project.name.trim()).slice(0, SHARED_BOARD_NAME_MAX);
              // "Everyone in <org> can join" is the Worker's to enforce: closed, the board is offered only
              // to this account and the people invited here (named by email, even if their invite fails).
              const created = yield* worker("POST", "/cloud/boards", {
                teamId: team,
                remote: repo,
                name: boardName,
                openToTeam: options.openToOrg,
                people: invites.map((i) => i.email),
              });
              // Invites go one by one; one the Worker refuses (already a member, a limit) does not undo the share.
              const invitesFailed: string[] = [];
              for (const invite of invites) {
                const answer = yield* auth.teamsRequest("POST", `/cloud/teams/${encodeURIComponent(team)}/invites`, { email: invite.email, role: invite.role });
                if (answer === undefined || answer.status < 200 || answer.status >= 300) invitesFailed.push(invite.email);
              }
              // Its people as the lookup lists them (the account is a member now).
              const listed = yield* auth.sharedBoards(repo);
              const board = sharedBoardFromCreate(created, repo, listed, who.email);
              if (board === null) return yield* failed("ShareBoard", "unavailable");
              yield* Settings.set(projectKey(BOARD_SHARED_KEY_PREFIX, projectId), joinedRow(board, who.sub));
              yield* Settings.remove(projectKey(BOARD_KEPT_LOCAL_KEY_PREFIX, projectId));
              yield* Settings.set(projectKey(BOARD_SHARE_OPTIONS_KEY_PREFIX, projectId), shareOptionsRow(board.boardId, options));
              return { sharing: boardSharingOf(board, [], undefined, options), invitesFailed };
            });
          // The organization: one of the account's, or a new one made now (its owner is this account).
          if (teamId !== undefined) return yield* shareTo(teamId);
          const name = newOrgName?.trim() ?? "";
          if (name === "") return yield* failed("ShareBoard", "refused", "Name the organization.");
          const made = (yield* worker("POST", "/cloud/teams", { name })) as { team?: { teamId?: unknown } } | null;
          if (typeof made?.team?.teamId !== "string") return yield* failed("ShareBoard", "unavailable");
          const madeId = made.team.teamId;
          // The organization stays made when what follows fails: the failure names it, so trying
          // again shares to it instead of making a second one.
          return yield* shareTo(madeId).pipe(
            Effect.mapError((e) => new BoardSharingFailed({ reason: e.reason, ...(e.message === undefined ? {} : { message: e.message }), teamId: madeId })),
          );
        }).pipe(provide, boundary("ShareBoard")),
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
