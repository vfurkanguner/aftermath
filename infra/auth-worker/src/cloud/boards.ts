import type { Ctx } from "../context.js";
import { json } from "../http.js";
import { randomToken } from "../jose.js";
import { bearer, unauthorized } from "../oidc.js";
import { hasPermission } from "../../../../packages/contracts/src/team-permissions.js";
import { badRequest, forbidden, permissionsIn, readBody, validName } from "./access.js";

/*
 * Shared boards (UI v2, Goal 5): which of the caller's teams shares a board for a repository. A
 * Mac opening a project sends the project's normalized git remote ("github.com/acme/app", made by
 * `remoteKey` in `@aftermath/contracts`) and gets the boards of the teams it is a member of for
 * that remote, so the board can offer "Acme shares a board for this repo". Only members see a
 * team's boards; an invite that was not accepted shows nothing.
 *
 * - `GET /cloud/boards?remote=<key>`: `{ boards: [{ boardId, teamId, teamName, name, people,
 *   members }] }` (`people`: the team's member count; `members`: the first few members' emails).
 * - `POST /cloud/boards` `{ teamId, remote, name }`: a team's owner or admin shares a board for
 *   the remote (one per team and remote; sharing it again answers the existing board).
 */

/** A normalized remote: `host/path`, lower case, no scheme, user, port or `.git` (`REMOTE_KEY_PATTERN` in contracts). */
const REMOTE_KEY = /^[a-z0-9.-]+(?:\/[a-z0-9._~-]+)+$/;
const REMOTE_KEY_MAX = 300;
const TEAM_ID = /^[A-Za-z0-9_-]{8,64}$/;
export const BOARDS_PER_TEAM = 200;
/** Members a listed board names (its offer shows their faces); `people` counts them all. */
export const MEMBERS_SHOWN = 4;

const validRemote = (x: unknown): x is string => typeof x === "string" && x.length <= REMOTE_KEY_MAX && REMOTE_KEY.test(x);

interface BoardRow {
  id: string;
  team_id: string;
  team_name: string;
  name: string;
}

const view = (r: BoardRow) => ({ boardId: r.id, teamId: r.team_id, teamName: r.team_name, name: r.name });

export const listBoards = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const remote = ctx.url.searchParams.get("remote");
  if (!validRemote(remote)) return badRequest("remote is a normalized git remote (host/owner/repo)");
  const { results } = await ctx.env.DB.prepare(
    `SELECT b.id, b.team_id, t.name AS team_name, b.name FROM shared_boards b
       JOIN teams t ON t.id = b.team_id
       JOIN team_members m ON m.team_id = b.team_id AND m.account_id = ?
      WHERE b.remote_key = ? ORDER BY b.created_at, b.rowid`,
  )
    .bind(who.sub, remote)
    .all<BoardRow>();
  // Who works on it, for the offer ("4 people", a few faces): the caller is a member, and members
  // already see each other's emails (`GET /cloud/teams`).
  const boards = await Promise.all(
    results.map(async (r) => {
      const { results: members } = await ctx.env.DB.prepare(
        "SELECT a.email FROM team_members m JOIN accounts a ON a.id = m.account_id WHERE m.team_id = ? ORDER BY m.created_at, m.rowid",
      )
        .bind(r.team_id)
        .all<{ email: string | null }>();
      return { ...view(r), people: members.length, members: members.slice(0, MEMBERS_SHOWN).map((m) => m.email ?? "") };
    }),
  );
  return json(200, { boards });
};

export const createBoard = async (ctx: Ctx): Promise<Response> => {
  const who = await bearer(ctx);
  if (who === null) return unauthorized();
  const body = await readBody(ctx);
  if (body instanceof Response) return body;
  if (typeof body.teamId !== "string" || !TEAM_ID.test(body.teamId)) return badRequest("teamId is required");
  if (!validRemote(body.remote)) return badRequest("remote is a normalized git remote (host/owner/repo)");
  if (!validName(body.name)) return badRequest("name is required (up to 100 characters)");
  const db = ctx.env.DB;
  const teamId = body.teamId;
  const permissions = await permissionsIn(db, who.sub, { kind: "team", id: teamId });
  if (permissions === null) return json(404, { error: "not_found" });
  // Sharing a board for the team is changing how its board runs: `board.manage` (owners and admins).
  if (!hasPermission(permissions, "board.manage")) return forbidden("sharing a board needs the permission to manage the team's boards");
  const team = await db.prepare("SELECT name FROM teams WHERE id = ?").bind(teamId).first<{ name: string }>();
  if (team === null) return json(404, { error: "not_found" });
  const existingBoard = async (): Promise<Response | null> => {
    const existing = await db.prepare("SELECT id, name FROM shared_boards WHERE team_id = ? AND remote_key = ?").bind(teamId, body.remote).first<{ id: string; name: string }>();
    return existing === null ? null : json(200, { board: { boardId: existing.id, teamId, teamName: team.name, name: existing.name } });
  };
  const before = await existingBoard();
  if (before !== null) return before;
  const count = await db.prepare("SELECT COUNT(*) AS n FROM shared_boards WHERE team_id = ?").bind(teamId).first<{ n: number }>();
  if ((count?.n ?? 0) >= BOARDS_PER_TEAM) return json(409, { error: "too_many_boards" });
  const id = `b-${randomToken(12)}`;
  const name = (body.name as string).trim();
  // Two shares of the same remote at once: the second one's insert does nothing and it answers
  // the board the first one made (UNIQUE (team_id, remote_key)).
  const inserted = await db
    .prepare("INSERT INTO shared_boards (id, team_id, remote_key, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (team_id, remote_key) DO NOTHING")
    .bind(id, teamId, body.remote, name, who.sub, ctx.nowS)
    .run();
  if ((inserted.meta?.changes ?? 1) === 0) {
    const raced = await existingBoard();
    if (raced !== null) return raced;
  }
  return json(201, { board: { boardId: id, teamId, teamName: team.name, name } });
};
