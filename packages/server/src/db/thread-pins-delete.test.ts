import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import * as CardRuns from "./card-runs.js";
import * as Cards from "./cards.js";
import { dbLayer } from "./client.js";
import * as Projects from "./projects.js";
import * as Threads from "./threads.js";

/** Sidebar pins (migration 0023) and deleting a thread. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "thread-pins-"));
  dirs.push(dir);
  return dir;
};

const run = <A>(dataDir: string, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(dataDir)), Effect.scoped, Effect.orDie));

const seed = (dataDir: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const project = yield* Projects.insertOrGet({ name: "p", path: join(dataDir, "proj") });
    const make = (id: string) =>
      Threads.insert({ id, projectId: project.id, title: id, agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
    yield* make("a");
    yield* make("b");
    yield* make("c");
    // Activity order c, b, a (newest first).
    yield* sql`UPDATE threads SET updated_at = '2026-01-01T00:00:01Z' WHERE id = 'a'`;
    yield* sql`UPDATE threads SET updated_at = '2026-01-01T00:00:02Z' WHERE id = 'b'`;
    yield* sql`UPDATE threads SET updated_at = '2026-01-01T00:00:03Z' WHERE id = 'c'`;
    return project.id;
  });

test("pinned threads list first, keep their first pin time, and unpin", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      const projectId = yield* seed(dir);
      const ids = () => Effect.map(Threads.listByProject(projectId), (rows) => rows.map((r) => r.id));
      const before = yield* ids();
      yield* Threads.setPinned("a", true);
      const pinnedOnce = Option.getOrThrow(yield* Threads.get("a")).pinnedAt;
      yield* Threads.setPinned("a", true);
      const pinnedTwice = Option.getOrThrow(yield* Threads.get("a")).pinnedAt;
      const updatedAt = Option.getOrThrow(yield* Threads.get("a")).updatedAt;
      const pinned = yield* ids();
      yield* Threads.setPinned("a", false);
      const unpinned = Option.getOrThrow(yield* Threads.get("a"));
      return { before, pinned, pinnedOnce, pinnedTwice, updatedAt, unpinned, after: yield* ids() };
    }),
  );
  expect(result.before).toEqual(["c", "b", "a"]);
  expect(result.pinned).toEqual(["a", "c", "b"]);
  expect(typeof result.pinnedOnce).toBe("string");
  expect(result.pinnedTwice).toBe(result.pinnedOnce);
  expect(result.updatedAt).toBe("2026-01-01T00:00:01Z");
  expect(result.unpinned.pinnedAt).toBeUndefined();
  expect(result.after).toEqual(["c", "b", "a"]);
});

test("delete removes the thread and its events, and gives a card's images back to the card", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = yield* seed(dir);
      yield* Cards.insert({
        id: "card-1",
        projectId,
        column: "done",
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* sql`UPDATE cards SET thread_id = 'a' WHERE id = 'card-1'`;
      const now = new Date().toISOString();
      for (const id of ["img-card", "img-chat"]) {
        yield* sql`INSERT INTO attachments (id, thread_id, turn_id, name, mime, kind, size, file_name, created_at)
          VALUES (${id}, 'a', 't1', ${id}, 'image/png', 'image', 1, ${`${id}.png`}, ${now})`;
      }
      yield* sql`INSERT INTO card_attachments (card_id, attachment_id, position) VALUES ('card-1', 'img-card', 0)`;
      yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, payload, created_at)
        VALUES ('a', 1, 't1', 'user-message', '{}', ${now})`.pipe(Effect.ignore);

      const doneCard = yield* Threads.activeCardOf("a");
      yield* sql`UPDATE cards SET column_id = 'review' WHERE id = 'card-1'`;
      const reviewCard = yield* Threads.activeCardOf("a");
      yield* sql`UPDATE cards SET column_id = 'done' WHERE id = 'card-1'`;

      yield* Threads.remove("a");
      const gone = yield* Threads.get("a");
      const attachments = yield* sql<{ id: string; threadId: string | null }>`SELECT id, thread_id AS threadId FROM attachments ORDER BY id`;
      const messages = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM messages WHERE thread_id = 'a'`;
      const card = yield* sql<{ threadId: string | null }>`SELECT thread_id AS threadId FROM cards WHERE id = 'card-1'`;
      const unsent = yield* Cards.unsentImages("card-1");
      return { doneCard, reviewCard, gone, attachments, messages: messages[0]?.n, card: card[0], unsent: unsent.map((i) => i.id) };
    }),
  );
  expect(Option.isNone(result.doneCard)).toBe(true);
  expect(Option.getOrNull(result.reviewCard)).toBe("card-1");
  expect(Option.isNone(result.gone)).toBe(true);
  expect(result.attachments).toEqual([{ id: "img-card", threadId: null }]);
  expect(result.messages).toBe(0);
  expect(result.card).toEqual({ threadId: null });
  expect(result.unsent).toEqual(["img-card"]);
});

test("a review run's thread is its card's chat: active while the card is in Review", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projectId = yield* seed(dir);
      yield* Cards.insert({
        id: "card-r",
        projectId,
        column: "review",
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      yield* CardRuns.insert({
        id: "run-r",
        cardId: "card-r",
        kind: "review",
        state: "pending",
        fromColumn: null,
        fromRank: null,
        titleSnapshot: "t",
        descriptionSnapshot: "",
        contentRev: 0,
      });
      yield* sql`UPDATE card_runs SET thread_id = 'b' WHERE id = 'run-r'`;
      const inReview = yield* Threads.activeCardOf("b");
      const isCard = yield* Threads.isCardThread("b");
      yield* sql`UPDATE cards SET column_id = 'done' WHERE id = 'card-r'`;
      const inDone = yield* Threads.activeCardOf("b");
      return { inReview: Option.getOrNull(inReview), isCard, inDone: Option.getOrNull(inDone), other: yield* Threads.isCardThread("c") };
    }),
  );
  expect(result).toEqual({ inReview: "card-r", isCard: true, inDone: null, other: false });
});

test("a thread is placed by hand in its part of the list, and leaves its place with it", async () => {
  const dir = freshDir();
  const result = await run(
    dir,
    Effect.gen(function* () {
      yield* seed(dir);
      const places = Effect.gen(function* () {
        const rows = yield* Effect.forEach(["a", "b", "c"], (id) => Effect.map(Threads.get(id), Option.getOrThrow));
        return rows.map((r) => `${r.id}${r.pinnedAt === undefined ? "" : "*"}${r.position ?? ""}`);
      });
      const updatedAt = Option.getOrThrow(yield* Threads.get("a")).updatedAt;
      yield* Threads.place("a", false, ["c", "a", "b", "gone"]);
      const sorted = yield* places;
      // `order` was read before c had its place: c stays first.
      yield* Threads.place("b", false, ["b", "a"]);
      const raced = yield* places;
      yield* Threads.place("a", true, ["a", "c"]);
      const pinned = yield* places;
      yield* Threads.setPinned("a", true);
      const again = yield* places;
      yield* Threads.setPinned("a", false);
      const unpinned = yield* places;
      yield* Threads.setArchived("c", true);
      yield* Threads.place("c", false, ["c", "b"]);
      return { sorted, raced, pinned, again, unpinned, archived: yield* places, updatedAt, after: Option.getOrThrow(yield* Threads.get("a")).updatedAt };
    }),
  );
  expect(result.sorted).toEqual(["a2", "b3", "c1"]);
  expect(result.raced).toEqual(["a3", "b2", "c1"]);
  expect(result.pinned).toEqual(["a*1", "b2", "c1"]);
  expect(result.again).toEqual(result.pinned);
  expect(result.unpinned).toEqual(["a", "b2", "c1"]);
  expect(result.archived).toEqual(["a", "b2", "c"]);
  expect(result.after).toBe(result.updatedAt);
});

test("mergeOrder keeps a thread the order lacks after the one it followed", () => {
  expect(Threads.mergeOrder([], ["b", "a", "b"])).toEqual(["b", "a"]);
  expect(Threads.mergeOrder(["a", "x", "b"], ["b", "a"])).toEqual(["b", "a", "x"]);
  expect(Threads.mergeOrder(["x", "y", "a"], ["a"])).toEqual(["x", "y", "a"]);
});
