import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expandRole } from "@aftermath/contracts";
import { Effect, Fiber, Layer, Stream } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { grantPermissionsOf, grantsOf } from "../db/remote-grants.js";
import { RemoteAccessRegistry, remoteAccessRegistryLayer } from "../remote/registry.js";
import { makeControlClient } from "./control-client.js";
import { rosterOf, syncRoster, type TeamMember } from "./team-roster.js";

/*
 * Cloud 4: a team's cloud host keeps its access table in line with the control plane's roster: a
 * member's grants follow its projects and permissions, a member who left is revoked, the host
 * owner's own accounts are never touched.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(body: Effect.Effect<A, unknown, RemoteAccessRegistry | SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "team-roster-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(Layer.provideMerge(remoteAccessRegistryLayer, dbLayer(dir))), Effect.scoped, Effect.orDie));
};

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);

const seed = Effect.gen(function* () {
  for (const id of ["web", "api"]) yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')`, [id, id, `/tmp/${id}`]);
  // The host owner (admitted by its own account), two team members, and a person paired another way.
  const accounts: [string, string, string | null, number][] = [
    ["r-owner", "owner", "acct-ada", 0],
    ["r-bob", "person", "acct-bob", 1],
    ["r-cy", "person", "acct-cy", 1],
    ["r-qr", "person", null, 0],
  ];
  for (const [id, kind, sub, team] of accounts) {
    yield* sqlRun(`INSERT INTO remote_accounts (id, kind, name, google_sub, created_at, team_member) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00Z', ?)`, [id, kind, id, sub, team]);
  }
  yield* sqlRun(`INSERT INTO remote_grants (account_id, project_id, granted_at, permissions) VALUES ('r-bob', 'web', 'x', 'project.read project.write')`);
});

const owner: TeamMember = { accountId: "acct-ada", permissions: expandRole("owner"), projects: null };

test("grants follow the roster; a member who left is revoked; others untouched", async () => {
  const revoked: string[] = [];
  const ended: string[] = [];
  const endSessions = (id: string) => Effect.sync(() => void ended.push(id));
  const result = await run(
    Effect.gen(function* () {
      yield* seed;
      const registry = yield* RemoteAccessRegistry;
      const roster: TeamMember[] = [owner, { accountId: "acct-bob", permissions: expandRole("viewer"), projects: ["web", "api"] }];
      const result = yield* syncRoster(roster, { registry, revoke: (id) => Effect.sync(() => void revoked.push(id)), endSessions });
      expect(yield* grantsOf("r-bob")).toEqual(["api", "web"]);
      expect(yield* grantPermissionsOf("r-bob", "web")).toEqual(["project.read"]);
      // Viewer → member: the same grants, now writing.
      yield* syncRoster([owner, { accountId: "acct-bob", permissions: expandRole("member"), projects: ["api"] }], { registry, revoke: () => Effect.void, endSessions });
      expect(yield* grantsOf("r-bob")).toEqual(["api"]);
      expect(yield* registry.isGranted("r-bob", false, "api", "project.write")).toBe(true);
      return result;
    }),
  );
  expect(result.revoked).toEqual(["r-cy"]);
  expect(revoked).toEqual(["r-cy"]);
  // Both syncs changed what a kept grant allows (web: member's to viewer's; api: viewer's to member's).
  expect(result.repermitted).toEqual(["r-bob"]);
  expect(ended).toEqual(["r-bob", "r-bob"]);
});

test("a member lowered on the same projects is told: its sessions end, the access log records it, its app hears the change", async () => {
  const ended: string[] = [];
  const endSessions = (id: string) => Effect.sync(() => void ended.push(id));
  await run(
    Effect.scoped(Effect.gen(function* () {
      yield* seed;
      const registry = yield* RemoteAccessRegistry;
      const member: TeamMember = { accountId: "acct-bob", permissions: expandRole("member"), projects: ["web"] };
      const cy: TeamMember = { accountId: "acct-cy", permissions: ["project.read"], projects: [] };
      yield* syncRoster([owner, member, cy], { registry, revoke: () => Effect.void, endSessions });
      ended.length = 0;
      // Same projects, same permissions: nothing to tell.
      const same = yield* syncRoster([owner, member, cy], { registry, revoke: () => Effect.void, endSessions });
      expect(same.repermitted).toEqual([]);
      expect(ended).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      const before = (yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM remote_audit WHERE event = 'grant' AND account_id = 'r-bob'`)[0]!.n;
      const heard = yield* registry.allChanges.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped);
      yield* Effect.yieldNow;
      // Member → Viewer on the same project.
      const lowered = yield* syncRoster([owner, { ...member, permissions: expandRole("viewer") }, cy], {
        registry,
        revoke: () => Effect.void,
        endSessions,
      });
      expect(lowered.repermitted).toEqual(["r-bob"]);
      expect(ended).toEqual(["r-bob"]);
      expect(yield* registry.isGranted("r-bob", false, "web", "project.write")).toBe(false);
      const audit = yield* sql<{ detail: string }>`SELECT detail FROM remote_audit WHERE event = 'grant' AND account_id = 'r-bob' ORDER BY rowid`;
      expect(audit.length).toBe(before + 1);
      expect(JSON.parse(audit.at(-1)!.detail)).toEqual({ projectId: "web", permissions: ["project.read"] });
      const [news] = yield* Fiber.join(heard);
      expect(news?.accountId).toBe("r-bob");
    })),
  );
});

test("a member made owner becomes an owner account; an empty roster changes nothing", async () => {
  const ended: string[] = [];
  await run(
    Effect.gen(function* () {
      yield* seed;
      const registry = yield* RemoteAccessRegistry;
      const none = yield* syncRoster([], { registry, revoke: () => Effect.die("never"), endSessions: () => Effect.die("never") });
      expect(none).toEqual({ revoked: [], regranted: [], rekinded: [], repermitted: [] });
      const result = yield* syncRoster([owner, { accountId: "acct-bob", permissions: expandRole("owner"), projects: null }, { accountId: "acct-cy", permissions: ["project.read"], projects: [] }], {
        registry,
        revoke: () => Effect.die("never"),
        endSessions: (id) => Effect.sync(() => void ended.push(id)),
      });
      expect(result.rekinded).toEqual(["r-bob"]);
      // Its open sockets end (they were admitted as a person), without revoking it.
      expect(ended).toEqual(["r-bob"]);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql<{ kind: string }>`SELECT kind FROM remote_accounts WHERE id = 'r-bob'`).toEqual([{ kind: "owner" }]);
      expect(yield* grantsOf("r-bob")).toEqual([]);
    }),
  );
});

test("the control client hands each answer's roster, with permissions and projects, to onAnswer", async () => {
  const seen: unknown[] = [];
  const client = makeControlClient({
    authUrl: "https://auth.test",
    token: "t",
    activity: () => ({ active: false, nextWakeAt: null }),
    fetch: async () =>
      new Response(
        JSON.stringify({
          idleMinutes: 30,
          members: [
            { accountId: "acct-ada", role: "owner", permissions: expandRole("owner"), projects: null },
            { accountId: "acct-bob", role: "viewer", permissions: ["project.read", "nonsense"], projects: ["web", 3] },
          ],
          limitsReached: [],
        }),
        { status: 200 },
      ),
    onAnswer: (answer) => seen.push(answer.members),
  });
  expect(await client.beat()).toBe(true);
  expect(seen).toEqual([
    [
      { accountId: "acct-ada", role: "owner", permissions: expandRole("owner"), projects: null },
      { accountId: "acct-bob", role: "viewer", permissions: ["project.read"], projects: ["web"] },
    ],
  ]);
});

test("a team account without its member's id is revoked", async () => {
  const revoked: string[] = [];
  await run(
    Effect.gen(function* () {
      yield* seed;
      yield* sqlRun(`INSERT INTO remote_accounts (id, kind, name, google_sub, created_at, team_member) VALUES ('r-nosub', 'person', 'x', NULL, '2026-01-01T00:00:00Z', 1)`);
      const registry = yield* RemoteAccessRegistry;
      yield* syncRoster([owner, { accountId: "acct-bob", permissions: ["project.read"], projects: [] }, { accountId: "acct-cy", permissions: ["project.read"], projects: [] }], {
        registry,
        revoke: (id) => Effect.sync(() => void revoked.push(id)),
        endSessions: () => Effect.die("never"),
      });
    }),
  );
  expect(revoked).toEqual(["r-nosub"]);
});

test("a member with no permission does not stop the roster: it is left out (revoked); an old control plane's answer is no roster", async () => {
  const answer = (members: unknown[]) =>
    makeControlClient({
      authUrl: "https://auth.test",
      token: "t",
      activity: () => ({ active: false, nextWakeAt: null }),
      fetch: async () => new Response(JSON.stringify({ idleMinutes: 30, members, limitsReached: [] }), { status: 200 }),
    });
  const withEmpty = answer([
    { accountId: "acct-ada", role: "owner", permissions: expandRole("owner"), projects: null },
    { accountId: "acct-bob", role: "custom", permissions: [], projects: [] },
  ]);
  await withEmpty.beat();
  expect(rosterOf(withEmpty.last()!)?.map((m) => m.accountId)).toEqual(["acct-ada"]);
  const old = answer([{ accountId: "acct-ada", role: "owner" }]);
  await old.beat();
  expect(rosterOf(old.last()!)).toBeUndefined();

  // The left-out member's account is revoked by the sync.
  const revoked: string[] = [];
  await run(
    Effect.gen(function* () {
      yield* seed;
      const registry = yield* RemoteAccessRegistry;
      yield* syncRoster(rosterOf(withEmpty.last()!)!, { registry, revoke: (id) => Effect.sync(() => void revoked.push(id)), endSessions: () => Effect.void });
    }),
  );
  expect(revoked.sort()).toEqual(["r-bob", "r-cy"]);
});

test("the host's claimant (an owner account by its Aftermath account) follows the roster: demoted, then removed", async () => {
  const revoked: string[] = [];
  const ended: string[] = [];
  await run(
    Effect.gen(function* () {
      yield* seed;
      const registry = yield* RemoteAccessRegistry;
      const ben: TeamMember = { accountId: "acct-ben", permissions: expandRole("owner"), projects: null };
      const deps = { registry, revoke: (id: string) => Effect.sync(() => void revoked.push(id)), endSessions: (id: string) => Effect.sync(() => void ended.push(id)) };
      // Ada (r-owner, the host's claimant) is lowered to a Viewer of web.
      const roster: TeamMember[] = [ben, { accountId: "acct-ada", permissions: ["project.read"], projects: ["web"] }, { accountId: "acct-bob", permissions: ["project.read"], projects: [] }, { accountId: "acct-cy", permissions: ["project.read"], projects: [] }];
      yield* syncRoster(roster, deps);
      const sql = yield* SqlClient.SqlClient;
      expect(yield* sql<{ kind: string; team: number }>`SELECT kind, team_member AS team FROM remote_accounts WHERE id = 'r-owner'`).toEqual([{ kind: "person", team: 1 }]);
      expect(yield* grantPermissionsOf("r-owner", "web")).toEqual(["project.read"]);
      expect(ended).toEqual(["r-owner"]);
      // Then removed from the team.
      yield* syncRoster([ben, roster[2]!, roster[3]!], deps);
    }),
  );
  expect(revoked).toEqual(["r-owner"]);
});
