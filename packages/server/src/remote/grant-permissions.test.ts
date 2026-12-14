import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DB_FILE, expandRole, projectPermissionFor, projectPart, REMOTE_ACCESS } from "@aftermath/contracts";
import { SqliteClient, SqliteMigrator } from "@effect/sql-sqlite-node";
import { Effect, Layer } from "effect";
import { Migrator, SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import { grantPermissionsOf } from "../db/remote-grants.js";
import { RemoteAccessRegistry, remoteAccessRegistryLayer } from "./registry.js";

/*
 * Cloud 4 (teams): per-project grants carry permissions, and the access guard's grant check asks
 * for the permission each project RPC needs (`registry.isGranted(..., need)`).
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "grant-permissions-"));
  dirs.push(dir);
  return dir;
};

const sqlRun = (text: string, params: ReadonlyArray<string | number | null> = []) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);

const seed = (dir: string) =>
  Effect.gen(function* () {
    for (const id of ["web", "api"]) {
      yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, '2026-01-01T00:00:00Z')`, [id, id, join(dir, id)]);
    }
    for (const id of ["bob", "cy"]) {
      yield* sqlRun(`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES (?, 'person', ?, '2026-01-01T00:00:00Z')`, [id, id]);
    }
  });

const withRegistry = <A>(dir: string, body: Effect.Effect<A, unknown, RemoteAccessRegistry | SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    body.pipe(Effect.provide(Layer.provideMerge(remoteAccessRegistryLayer, dbLayer(dir))), Effect.scoped, Effect.orDie),
  );

describe("migration 0073: grants made before keep what they allowed", () => {
  test("an existing grant reads, writes and manages the board", async () => {
    const dir = freshDir();
    const earlier = Object.fromEntries(Object.entries(migrations).filter(([key]) => key < "0073"));
    const connected = SqliteClient.layer({ filename: join(dir, DB_FILE) });
    const layer = Layer.provideMerge(SqliteMigrator.layer({ loader: Migrator.fromRecord(earlier) }), connected);
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* seed(dir);
        yield* sqlRun(`INSERT INTO remote_grants (account_id, project_id, granted_at) VALUES ('bob', 'web', '2026-01-01T00:00:00Z')`);
      }).pipe(Effect.provide(layer), Effect.scoped, Effect.orDie),
    );
    const after = await withRegistry(dir, grantPermissionsOf("bob", "web"));
    expect(after).toEqual(["project.read", "project.write", "board.manage"]);
  });
});

describe("grant checks by permission", () => {
  test("a viewer's grant reads but cannot run, write or manage; a member's runs but cannot manage the board", async () => {
    const dir = freshDir();
    await withRegistry(
      dir,
      Effect.gen(function* () {
        yield* seed(dir);
        const registry = yield* RemoteAccessRegistry;
        yield* registry.setGrants("cy", ["web"], projectPart(expandRole("viewer")));
        yield* registry.setGrants("bob", ["web", "api"], projectPart(expandRole("member")));

        const may = (account: string, project: string, tag: string) => registry.isGranted(account, false, project, projectPermissionFor(tag));
        expect(yield* may("cy", "web", "SubscribeThread")).toBe(true);
        expect(yield* may("cy", "web", "WatchBoard")).toBe(true);
        expect(yield* may("cy", "web", "SendMessage")).toBe(false);
        expect(yield* may("cy", "web", "WriteTerminal")).toBe(false);
        expect(yield* may("cy", "web", "RespondToApproval")).toBe(false);
        expect(yield* may("cy", "api", "SubscribeThread")).toBe(false);

        expect(yield* may("bob", "api", "SendMessage")).toBe(true);
        expect(yield* may("bob", "api", "SetBoardPresets")).toBe(false);
        expect(yield* may("bob", "api", "DeleteCard")).toBe(false);

        // The owner may do anything in a project that exists.
        expect(yield* registry.isGranted("owner", true, "web", "board.manage")).toBe(true);
        expect(yield* registry.isGranted("owner", true, "nope", "project.read")).toBe(false);
      }),
    );
  });

  test("every project RPC is refused to a grant without its permission, allowed with it", async () => {
    const dir = freshDir();
    await withRegistry(
      dir,
      Effect.gen(function* () {
        yield* seed(dir);
        const registry = yield* RemoteAccessRegistry;
        yield* registry.setGrants("cy", ["web"], ["project.read"]);
        yield* registry.setGrants("bob", ["web"], ["board.manage"]);
        for (const [tag, cls] of Object.entries(REMOTE_ACCESS)) {
          if (cls.kind !== "project") continue;
          const need = projectPermissionFor(tag);
          expect([tag, yield* registry.isGranted("cy", false, "web", need)]).toEqual([tag, need === "project.read"]);
          expect([tag, yield* registry.isGranted("bob", false, "web", need)]).toEqual([tag, true]);
          expect([tag, yield* registry.isGranted("bob", false, "api", need)]).toEqual([tag, false]);
        }
      }),
    );
  });

  test("changing a grant's permissions keeps the grant; omitting them keeps each grant's own; none at all grants nothing", async () => {
    const dir = freshDir();
    await withRegistry(
      dir,
      Effect.gen(function* () {
        yield* seed(dir);
        const registry = yield* RemoteAccessRegistry;
        yield* registry.setGrants("bob", ["web"], ["project.write"]);
        const change = yield* registry.setGrants("bob", ["web"], ["project.read"]);
        // No project granted or taken away; the kept one allows something else now.
        expect(change).toEqual({ granted: [], removed: [], changed: ["web"] });
        expect(yield* grantPermissionsOf("bob", "web")).toEqual(["project.read"]);

        // Omitted: the kept grant keeps its own; a new one gets what grants always allowed.
        yield* registry.setGrants("bob", ["web", "api"]);
        expect(yield* grantPermissionsOf("bob", "web")).toEqual(["project.read"]);
        expect(yield* grantPermissionsOf("bob", "api")).toEqual(["project.read", "project.write", "board.manage"]);

        // Only team permissions (no project part): no project grant at all.
        const none = yield* registry.setGrants("bob", ["web", "api"], []);
        expect(none.removed).toEqual(["api", "web"]);
        expect([...(yield* registry.grants("bob", false))]).toEqual([]);
      }),
    );
  });
});
