import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectPermission } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import { resolveProject } from "./resolvers.js";

/*
 * Cloud 4 review: `TakeOverDevice` moves a live device session into another chat; that chat's
 * project must be granted with the permission the take-over needs (writing), not just reading.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PERSON = { deviceId: "d1", accountId: "a-bob", name: "Bob", isOwner: false };

test("taking a device over into a chat of a project the caller only reads is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "take-over-"));
  dirs.push(dir);
  const asked: string[] = [];
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["a", "b"]) {
        yield* sql`INSERT INTO projects (id, name, path, created_at) VALUES (${id}, ${id}, ${join(dir, id)}, '2026-01-01T00:00:00Z')`;
        yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, created_at, updated_at, shared_at)
          VALUES (${`t-${id}`}, ${id}, ${id}, 'claude', 'm', 'auto', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`;
      }
      // Bob writes in project a, only reads project b.
      const grants: Record<string, ProjectPermission[]> = { a: ["project.read", "project.write"], b: ["project.read"] };
      const resolution = yield* resolveProject("device-take-over", { deviceSessionId: "s1", chatKey: "t-b" }, PERSON, {
        sql,
        projectOfTerminal: () => Effect.succeed(undefined),
        uploaderOf: () => Effect.succeed(Option.none()),
        chatOfDeviceSession: (id) => (id === "s1" ? "t-a" : undefined),
        deviceSessionGrantee: () => undefined,
        granted: (_caller, projectId, need = "project.read") => Effect.sync(() => (asked.push(`${projectId}:${need}`), grants[projectId]?.includes(need) ?? false)),
      });
      expect(resolution.projectId).toBe("a");
      return yield* Effect.result(resolution.secondary);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
  expect(asked).toEqual(["b:project.write"]);
  expect(outcome._tag).toBe("Failure");
});
