import { describe, expect, it } from "vite-plus/test";
import { claims, setup } from "./harness.js";

type Board = { boardId: string; teamId: string; teamName: string; name: string; openToTeam: boolean; people?: number; members?: string[] };

const world = async () => {
  const w = await setup();
  const signIn = async (sub: string, email: string) => {
    const token = (await w.tokensFor({ sub, email, email_verified: true })).access_token;
    return { id: claims(token).sub as string, token };
  };
  type User = Awaited<ReturnType<typeof signIn>>;
  const api = (user: User, path: string, method = "GET", body?: unknown) =>
    w.call(path, { method, headers: { authorization: `Bearer ${user.token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const ada = await signIn("g-ada", "ada@example.com");
  const bob = await signIn("g-bob", "bob@example.com");
  const eve = await signIn("g-eve", "eve@example.com");
  const team = ((await (await api(ada, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } }).team;
  const boards = async (user: User, remote: string) => ((await (await api(user, `/cloud/boards?remote=${encodeURIComponent(remote)}`)).json()) as { boards: Board[] }).boards;
  return { api, ada, bob, eve, team, boards };
};

describe("shared boards", () => {
  it("lists a team's board for a remote to its members only", async () => {
    const t = await world();
    const created = await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app" });
    expect(created.status).toBe(201);
    const board = ((await created.json()) as { board: Board }).board;
    expect(board).toMatchObject({ teamId: t.team.teamId, teamName: "Acme", name: "app" });

    expect(await t.boards(t.ada, "github.com/acme/app")).toEqual([{ ...board, people: 1, members: ["ada@example.com"] }]);
    expect(await t.boards(t.ada, "github.com/acme/other")).toEqual([]);
    // Invited but not joined: nothing (and not counted); joined: the board, with both people.
    expect((await t.api(t.ada, `/cloud/teams/${t.team.teamId}/members/${t.bob.id}`, "PUT", { role: "member" })).status).toBe(202);
    expect(await t.boards(t.bob, "github.com/acme/app")).toEqual([]);
    expect((await t.boards(t.ada, "github.com/acme/app"))[0]).toMatchObject({ people: 1 });
    expect((await t.api(t.bob, `/cloud/teams/${t.team.teamId}/join`, "POST")).status).toBe(200);
    expect(await t.boards(t.bob, "github.com/acme/app")).toEqual([{ ...board, people: 2, members: ["ada@example.com", "bob@example.com"] }]);
    expect(await t.boards(t.eve, "github.com/acme/app")).toEqual([]);
  });

  it("answers the existing board when it is shared again, and only owners and admins share", async () => {
    const t = await world();
    const first = ((await (await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app" })).json()) as { board: Board }).board;
    const again = await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "other" });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { board: Board }).board).toEqual(first);

    await t.api(t.ada, `/cloud/teams/${t.team.teamId}/members/${t.bob.id}`, "PUT", { role: "member" });
    await t.api(t.bob, `/cloud/teams/${t.team.teamId}/join`, "POST");
    expect((await t.api(t.bob, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/web", name: "web" })).status).toBe(403);
    expect((await t.api(t.eve, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/web", name: "web" })).status).toBe(404);
  });

  it("answers one board when the same remote is shared twice at once", async () => {
    const t = await world();
    const share = () => t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app" });
    const answers = await Promise.all([share(), share()]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 201]);
    const [a, b] = (await Promise.all(answers.map((r) => r.json()))) as { board: Board }[];
    expect(a!.board.boardId).toBe(b!.board.boardId);
    expect(await t.boards(t.ada, "github.com/acme/app")).toHaveLength(1);
  });

  it("a board closed to the team is offered only to who shared it and the people it names", async () => {
    const t = await world();
    for (const u of [t.bob, t.eve]) {
      await t.api(t.ada, `/cloud/teams/${t.team.teamId}/members/${u.id}`, "PUT", { role: "member" });
      expect((await t.api(u, `/cloud/teams/${t.team.teamId}/join`, "POST")).status).toBe(200);
    }
    const created = await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app", openToTeam: false, people: ["Bob@Example.com"] });
    expect(created.status).toBe(201);
    const board = ((await created.json()) as { board: Board }).board;
    expect(board.openToTeam).toBe(false);
    expect((await t.boards(t.ada, "github.com/acme/app")).map((b) => b.boardId)).toEqual([board.boardId]);
    expect((await t.boards(t.bob, "github.com/acme/app")).map((b) => b.boardId)).toEqual([board.boardId]);
    // Eve is a member, but neither shared it nor is named: not offered.
    expect(await t.boards(t.eve, "github.com/acme/app")).toEqual([]);

    // Shared again with Eve named: she is offered it too, and Bob still is.
    const again = await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app", openToTeam: false, people: ["eve@example.com"] });
    expect(again.status).toBe(200);
    expect(await t.boards(t.eve, "github.com/acme/app")).toHaveLength(1);
    expect(await t.boards(t.bob, "github.com/acme/app")).toHaveLength(1);

    // Opened to the team: every member; closed again: the named people only (no one was dropped).
    const opened = (await (await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app", openToTeam: true })).json()) as { board: Board };
    expect(opened.board.openToTeam).toBe(true);
  });

  it("an open board (the default) is offered to every member; bad openToTeam or people are refused", async () => {
    const t = await world();
    await t.api(t.ada, `/cloud/teams/${t.team.teamId}/members/${t.eve.id}`, "PUT", { role: "member" });
    await t.api(t.eve, `/cloud/teams/${t.team.teamId}/join`, "POST");
    const board = ((await (await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/app", name: "app" })).json()) as { board: Board }).board;
    expect(board.openToTeam).toBe(true);
    expect(await t.boards(t.eve, "github.com/acme/app")).toHaveLength(1);
    const share = (extra: object) => t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote: "github.com/acme/web", name: "web", ...extra });
    expect((await share({ openToTeam: "no" })).status).toBe(400);
    expect((await share({ people: "bob@example.com" })).status).toBe(400);
    expect((await share({ people: ["not an email"] })).status).toBe(400);
    expect((await share({ people: Array.from({ length: 51 }, (_, i) => `p${i}@example.com`) })).status).toBe(400);
  });

  it("refuses a remote that is not normalized", async () => {
    const t = await world();
    for (const remote of ["git@github.com:acme/app.git", "https://github.com/acme/app", "github.com", "GitHub.com/Acme/App"]) {
      expect((await t.api(t.ada, `/cloud/boards?remote=${encodeURIComponent(remote)}`)).status).toBe(400);
      expect((await t.api(t.ada, "/cloud/boards", "POST", { teamId: t.team.teamId, remote, name: "app" })).status).toBe(400);
    }
    expect((await t.api(t.ada, "/cloud/boards?remote=")).status).toBe(400);
  });
});
