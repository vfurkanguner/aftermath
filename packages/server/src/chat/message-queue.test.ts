import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Queued from "../db/queued-messages.js";
import * as Threads from "../db/threads.js";
import type { AttachmentStoreShape } from "../media/attachment-store.js";
import { LOCAL_QUEUE_CALLER, makeMessageQueue, type MessageQueue } from "./message-queue.js";

/** A queue that waits for a time (`sendAt`): an account's limit opening again. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const withQueue = (body: (queue: MessageQueue, sent: string[]) => Effect.Effect<void, unknown, SqlClient.SqlClient>): Promise<void> => {
  const dir = mkdtempSync(join(tmpdir(), "message-queue-"));
  dirs.push(dir);
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
    yield* Threads.insert({ id: "t", projectId: project.id, title: "t", agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
    const sent: string[] = [];
    const queue = makeMessageQueue({
      sql,
      attachments: { checkPending: () => Effect.succeed([]) } as unknown as AttachmentStoreShape,
      ensureThread: () => Effect.void,
      busy: () => false,
      stopTurn: () => Effect.succeed(false),
      send: (threadId, text, _ids, _actor, _owner, queuedId) =>
        Queued.remove(threadId, queuedId).pipe(
          Effect.provideService(SqlClient.SqlClient, sql),
          Effect.tap(() => Effect.sync(() => sent.push(text))),
          Effect.as({ turnId: "turn" }),
        ),
      workspaceChanged: Effect.void,
    });
    yield* body(queue, sent);
  }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie, Effect.runPromise);
};
const later = (ms: number): string => new Date(Date.now() + ms).toISOString();

test("a message with a time waits for it, over a failed turn and a restart, then goes", () =>
  withQueue((queue, sent) =>
    Effect.gen(function* () {
      const at = later(300);
      yield* queue.enqueue("t", "go on", [], undefined, true, at);
      yield* queue.sendDue;
      yield* queue.afterTurn("t", "failed");
      yield* queue.boot;
      const waiting = yield* queue.snapshot;
      expect([sent, waiting.resumesAt("t"), waiting.paused("t")]).toEqual([[], at, undefined]);
      yield* Effect.sleep(320);
      yield* queue.sendDue;
      expect(sent).toEqual(["go on"]);
      expect((yield* queue.snapshot).resumesAt("t")).toBeUndefined();
    }),
  ));

test("Send now goes before the time, and a time gone by sends at once", () =>
  withQueue((queue, sent) =>
    Effect.gen(function* () {
      yield* queue.enqueue("t", "one", [], undefined, true, later(60_000));
      yield* queue.sendNow("t", LOCAL_QUEUE_CALLER, false, undefined);
      yield* queue.enqueue("t", "two", [], undefined, true, later(-1_000));
      expect(sent).toEqual(["one", "two"]);
    }),
  ));

test("a failed turn still pauses a plain queue", () =>
  withQueue((queue, sent) =>
    Effect.gen(function* () {
      yield* Queued.append({ id: "q", threadId: "t", text: "next", attachments: [], actor: undefined, actorIsOwner: true });
      yield* queue.afterTurn("t", "failed");
      yield* queue.sendDue;
      const now = yield* queue.snapshot;
      expect([sent, now.paused("t"), now.resumesAt("t")]).toEqual([[], "failed", undefined]);
    }),
  ));
