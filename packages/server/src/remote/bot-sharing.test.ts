import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccessGuard, NotFound, type Thread } from "@aftermath/contracts";
import { Deferred, Effect, Fiber, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Threads from "../db/threads.js";
import { DeviceService } from "../device/device-service.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { accessGuardLayer, Caller, LOCAL_CALLER, remoteCallerOf } from "./access-guard.js";
import { workspaceFor } from "./filters.js";
import { RemoteAccessRegistry, remoteAccessRegistryLayer } from "./registry.js";

/* 0117: a bot's conversation is its owner's and those the bot is shared with; they read and talk in it, and nothing more. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const AT = "2026-01-01T00:00:00Z";
const sqlRun = (text: string, params: ReadonlyArray<string> = []) => Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(text, params)).pipe(Effect.orDie);
const seed = Effect.gen(function* () {
  yield* sqlRun(`INSERT INTO projects (id, name, path, created_at) VALUES ('web', 'web', '/web', ?)`, [AT]);
  for (const [id, may] of [["mina", "project.read"], ["tom", "project.read project.write board.manage"], ["cy", ""]] as const) {
    yield* sqlRun(`INSERT INTO remote_accounts (id, kind, name, created_at) VALUES (?, 'person', ?, ?)`, [id, id, AT]);
    if (may !== "") yield* sqlRun(`INSERT INTO remote_grants (account_id, project_id, granted_at, permissions) VALUES (?, 'web', ?, ?)`, [id, AT, may]);
  }
  for (const id of ["otto", "plain"]) yield* Threads.insert({ id, projectId: "web", title: id, agent: "claude", model: "m", permissionMode: "auto", accountId: "default" });
  yield* sqlRun(`INSERT INTO bots (id, project_id, thread_id, shape, hue, job, asks, setup, timezone, created_at) VALUES ('b', 'web', 'otto', 'moon', 205, 'x', '{}', '{}', 'UTC', 1)`);
  for (const id of ["mina", "cy"]) yield* sqlRun(`INSERT INTO bot_people (bot_id, account_id, can, added_at) VALUES ('b', ?, 'ask', 1)`, [id]);
});
const person = (id: string) => remoteCallerOf({ deviceId: `d-${id}`, accountId: id, name: id, isOwner: false });
const unused = <I, S>(tag: { readonly of: (s: S) => S } & I) => Layer.succeed(tag as never, new Proxy({ list: Effect.succeed([]) }, { get: (t, k) => (k in t ? t[k as never] : () => Effect.succeed(Option.none())) }) as never);

const run = <A>(body: Effect.Effect<A, unknown, any>) => {
  const dir = mkdtempSync(join(tmpdir(), "bot-sharing-"));
  dirs.push(dir);
  const base = Layer.provideMerge(remoteAccessRegistryLayer, dbLayer(dir));
  const guard = Layer.provide(accessGuardLayer(), Layer.mergeAll(unused(TerminalService as never), unused(AttachmentStore as never), unused(DeviceService as never)));
  return Effect.runPromise(body.pipe(Effect.provide(Layer.provideMerge(guard, base)), Effect.scoped, Effect.orDie) as Effect.Effect<A>);
};
/** What `caller` gets from calling `tag` about `threadId`: "ok" or the refusal. */
const ask = (caller: unknown, tag: string, threadId: string, handler: Effect.Effect<unknown, unknown> = Effect.succeed("ok"), more: object = {}) =>
  Effect.gen(function* () {
    const guard = (yield* AccessGuard) as unknown as (h: unknown, o: unknown) => Effect.Effect<unknown, unknown>;
    return yield* guard(handler, { rpc: { _tag: tag, successSchema: NotFound }, payload: { threadId, ...more }, headers: {} }).pipe(
      Effect.provideService(Caller, caller as never),
      Effect.catch((e) => Effect.succeed(e)),
    );
  });
const MISSING = { _tag: "NotFound", what: "thread", id: "otto" };

test("someone it is shared with reads and talks, and changes nothing of it; anyone else finds no such thread", () =>
  run(
    Effect.gen(function* () {
      yield* seed;
      for (const tag of ["SubscribeThread", "SendMessage", "QueueMessage", "InterruptTurn"]) expect([tag, yield* ask(person("mina"), tag, "otto")]).toEqual([tag, "ok"]);
      for (const tag of ["RenameThread", "SetThreadShared", "SetPermissionMode", "SetThreadAgent", "SetThreadEffort", "SetThreadSandbox", "StopBackgroundJob", "GetDiff"]) {
        expect([tag, yield* ask(person("mina"), tag, "otto")]).toMatchObject([tag, MISSING]);
      }
      // Everything in the project is his to use, and the bot is not.
      for (const tag of ["SubscribeThread", "SendMessage", "RenameThread"]) expect([tag, yield* ask(person("tom"), tag, "otto")]).toMatchObject([tag, MISSING]);
      // On its list, without its project.
      for (const tag of ["SubscribeThread", "SendMessage"]) expect([tag, yield* ask(person("cy"), tag, "otto")]).toMatchObject([tag, MISSING]);
      // It gives her nothing in other threads.
      yield* Threads.setShared("plain", true);
      expect(yield* ask(person("mina"), "SubscribeThread", "plain")).toBe("ok");
      expect(yield* ask(person("mina"), "SendMessage", "plain")).toMatchObject({ _tag: "NotFound" });
      expect(yield* ask(LOCAL_CALLER, "RenameThread", "otto")).toBe("ok");
    }),
  ));

test("no longer shared: what they have open ends at once, for them only, and says the thread is gone", () =>
  run(
    Effect.gen(function* () {
      yield* seed;
      yield* sqlRun(`INSERT INTO bot_people (bot_id, account_id, can, added_at) VALUES ('b', 'tom', 'work', 2)`);
      const started = yield* Deferred.make<void>();
      const open = (id: string) => ask(person(id), "SubscribeThread", "otto", Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)));
      const [mina, tom] = [yield* Effect.forkChild(open("mina")), yield* Effect.forkChild(open("tom"))];
      yield* Deferred.await(started);
      yield* Effect.sleep(20);
      yield* sqlRun(`DELETE FROM bot_people WHERE account_id = 'mina'`);
      yield* (yield* RemoteAccessRegistry).endThreadFor("otto", "mina");
      expect(yield* Fiber.join(mina)).toMatchObject(MISSING);
      expect(tom.pollUnsafe()).toBeUndefined();
    }),
  ));

test("their list of threads has it, without who else has it", () =>
  run(
    Effect.gen(function* () {
      yield* seed;
      const threads = (yield* Threads.listByProject("web")) as unknown as ReadonlyArray<Thread>;
      const seen = (id: string) => workspaceFor({ projects: [{ project: { id: "web" }, threads }] } as never, new Set(["web"]), id).projects[0]!.threads;
      expect(threads.find((t) => t.id === "otto")!.people).toEqual(["cy", "mina"]);
      expect(seen("mina").map((t) => [t.id, t.people])).toEqual([["otto", undefined]]);
      expect(seen("tom")).toEqual([]);
    }),
  ));
