import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MERGE_AUTO_KEY_PREFIX, MERGE_CHECKS_KEY_PREFIX } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";
import { parseMergeChecks } from "./merge-queue.js";
import { saveMergeSettings } from "./merge-settings.js";

/* AFT-561: saving the merge settings retries the project's waiting cards, as unpausing does. */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const withDb = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "merge-settings-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.orDie));
};

describe("AFT-561: SetMergeSettings kicks the project's queue", () => {
  test("saved settings run a pass that retries the waiting cards", async () => {
    const kicks: Array<[string, boolean]> = [];
    const hooks = { kick: (projectId: string, retryWaiting: boolean) => Effect.sync(() => void kicks.push([projectId, retryWaiting])) };
    const checks = await withDb(
      Effect.gen(function* () {
        expect(yield* saveMergeSettings(() => hooks, { projectId: "p1", auto: true, checks: [" npm test "] })).toBe(true);
        expect(Option.getOrNull(yield* Settings.get(projectKey(MERGE_AUTO_KEY_PREFIX, "p1")))).toBe("true");
        return parseMergeChecks(yield* Settings.get(projectKey(MERGE_CHECKS_KEY_PREFIX, "p1")));
      }),
    );
    expect(checks).toEqual(["npm test"]);
    expect(kicks).toEqual([["p1", true]]);
  });

  test("a bad checks list writes nothing and kicks nothing; with the queue off nothing is kicked", async () => {
    const kicks: string[] = [];
    const hooks = { kick: (projectId: string) => Effect.sync(() => void kicks.push(projectId)) };
    await withDb(
      Effect.gen(function* () {
        expect(yield* saveMergeSettings(() => hooks, { projectId: "p1", checks: ["x".repeat(100_000)] })).toBe(false);
        expect(Option.isNone(yield* Settings.get(projectKey(MERGE_CHECKS_KEY_PREFIX, "p1")))).toBe(true);
        expect(yield* saveMergeSettings(() => null, { projectId: "p1", auto: false })).toBe(true);
      }),
    );
    expect(kicks).toEqual([]);
  });
});
