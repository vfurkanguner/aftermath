import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Attachments from "../db/attachments.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { PDF_DOCUMENT_THREAD_BYTES, UPLOAD_CHUNK_BYTES } from "@aftermath/contracts";
import { AttachmentStore, attachmentStoreLayer } from "./attachment-store.js";

/**
 * Per-thread attachment folders: a sent attachment moves into `attachments/<threadId>/`, the only
 * part of the store a sandboxed turn of that thread may read; the boot sweep moves files stored
 * flat before that, and finishes a move a crash cut short.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "attachment-store-"));
  dirs.push(dir);
  return dir;
};

const THREAD_A = "a1b2c3d4-0000-4000-8000-00000000000a";
const THREAD_B = "a1b2c3d4-0000-4000-8000-00000000000b";
const SECRET = "API_TOKEN=not-a-real-secret\n";

const run = <A>(dataDir: string, body: Effect.Effect<A, unknown, AttachmentStore | SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    body.pipe(
      Effect.provide(attachmentStoreLayer(dataDir).pipe(Layer.provideMerge(dbLayer(dataDir)))),
      Effect.scoped,
      Effect.orDie,
    ),
  );

const seedThreads = Effect.gen(function* () {
  const project = yield* Projects.insertOrGet({ name: "p", path: "/nonexistent/p" });
  for (const id of [THREAD_A, THREAD_B]) {
    yield* Threads.insert({ id, projectId: project.id, title: id, agent: "claude", model: "m", permissionMode: "ask", accountId: "claude-default" });
  }
});

/** Uploads one small text file; returns its id. */
const upload = (name: string, text: string) =>
  Effect.gen(function* () {
    const store = yield* AttachmentStore;
    const bytes = new TextEncoder().encode(text);
    const { attachmentId } = yield* store.begin({ name, mime: "text/plain", size: bytes.byteLength, clientId: 1 });
    yield* store.append({ attachmentId, offset: 0, bytes });
    yield* store.commit(attachmentId);
    return attachmentId;
  });

/** Uploads a one-page PDF padded to `size` bytes, in upload-sized chunks; returns its id. */
const uploadPdf = (name: string, size: number) =>
  Effect.gen(function* () {
    const store = yield* AttachmentStore;
    const bytes = new Uint8Array(size).fill(0x20);
    bytes.set(new TextEncoder().encode("%PDF-1.7\n1 0 obj << /Type /Page >> endobj\n"));
    const { attachmentId } = yield* store.begin({ name, mime: "application/pdf", size, clientId: 1 });
    for (let offset = 0; offset < size; offset += UPLOAD_CHUNK_BYTES) {
      yield* store.append({ attachmentId, offset, bytes: bytes.subarray(offset, offset + UPLOAD_CHUNK_BYTES) });
    }
    yield* store.commit(attachmentId);
    return attachmentId;
  });

/** The turn's user message: without one the boot sweep returns the bind to pending. */
const userMessage = (threadId: string, turnId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
      VALUES (${threadId}, 1, ${turnId}, 'user-message', '{}', '2026-12-11T00:00:00Z')`;
  });

test("a pending upload sits flat; binding moves it into the thread's own folder", async () => {
  const dataDir = freshDir();
  const out = await run(
    dataDir,
    Effect.gen(function* () {
      yield* seedThreads;
      const store = yield* AttachmentStore;
      const id = yield* upload("prod.env", SECRET);
      const pending = Option.getOrThrow(yield* Attachments.get(id));
      const pendingPath = join(store.dir, pending.fileName);
      const pendingExisted = existsSync(pendingPath);
      const [bound] = yield* store.bindForTurn([id], THREAD_A, "turn-1");
      const row = Option.getOrThrow(yield* Attachments.get(id));
      return { dir: store.dir, pending, pendingPath, pendingExisted, bound: bound!, row, pathOf: yield* store.pathOf(id) };
    }),
  );
  expect(out.pending.fileName).not.toContain("/");
  expect(out.pendingExisted).toBe(true);
  expect(out.row.fileName).toBe(`${THREAD_A}/${out.pending.fileName}`);
  expect(out.bound.path).toBe(join(out.dir, THREAD_A, out.pending.fileName));
  expect(readFileSync(out.bound.path, "utf8")).toBe(SECRET);
  expect(existsSync(out.pendingPath)).toBe(false);
  expect(Option.getOrThrow(out.pathOf)).toBe(out.bound.path);
  // Nothing of it in the other thread's folder.
  expect(existsSync(join(out.dir, THREAD_B))).toBe(false);
});

test("a move into the thread folder that fails keeps the row and the turn's path on the file where it is", async () => {
  const dataDir = freshDir();
  const out = await run(
    dataDir,
    Effect.gen(function* () {
      yield* seedThreads;
      const store = yield* AttachmentStore;
      const id = yield* upload("notes.txt", "still here\n");
      const flat = Option.getOrThrow(yield* Attachments.get(id)).fileName;
      // A file where the thread's folder would go: the move cannot make it.
      writeFileSync(join(store.dir, THREAD_A), "in the way");
      const [bound] = yield* store.bindForTurn([id], THREAD_A, "turn-1");
      const row = Option.getOrThrow(yield* Attachments.get(id));
      return { dir: store.dir, flat, bound: bound!, row, pathOf: Option.getOrThrow(yield* store.pathOf(id)) };
    }),
  );
  expect(out.row.threadId).toBe(THREAD_A);
  expect(out.row.fileName).toBe(out.flat);
  expect(out.bound.path).toBe(join(out.dir, out.flat));
  expect(readFileSync(out.bound.path, "utf8")).toBe("still here\n");
  expect(out.pathOf).toBe(out.bound.path);
});

test("boot sweep: a sent file stored flat (before folders) moves into its thread folder", async () => {
  const dataDir = freshDir();
  const id = await run(
    dataDir,
    Effect.gen(function* () {
      yield* seedThreads;
      const store = yield* AttachmentStore;
      const id = yield* upload("notes.txt", "hello\n");
      yield* store.bindForTurn([id], THREAD_A, "turn-1");
      yield* userMessage(THREAD_A, "turn-1");
      // As an earlier version left it: the row and the file flat.
      const row = Option.getOrThrow(yield* Attachments.get(id));
      const flat = row.fileName.split("/")[1]!;
      renameSync(join(store.dir, row.fileName), join(store.dir, flat));
      yield* Attachments.setFileName(id, flat);
      return id;
    }),
  );
  const out = await run(
    dataDir,
    Effect.gen(function* () {
      const store = yield* AttachmentStore;
      yield* store.collectGarbage;
      return { dir: store.dir, row: Option.getOrThrow(yield* Attachments.get(id)) };
    }),
  );
  expect(out.row.threadId).toBe(THREAD_A);
  expect(out.row.fileName.startsWith(`${THREAD_A}/`)).toBe(true);
  expect(readFileSync(join(out.dir, out.row.fileName), "utf8")).toBe("hello\n");
  expect(existsSync(join(out.dir, out.row.fileName.split("/")[1]!))).toBe(false);
});

test("boot sweep: a bind whose move never ran gets its file; unknown files in a thread folder go", async () => {
  const dataDir = freshDir();
  const { id, fileName } = await run(
    dataDir,
    Effect.gen(function* () {
      yield* seedThreads;
      const store = yield* AttachmentStore;
      const id = yield* upload("a.txt", "kept\n");
      yield* store.bindForTurn([id], THREAD_A, "turn-1");
      yield* userMessage(THREAD_A, "turn-1");
      const row = Option.getOrThrow(yield* Attachments.get(id));
      // The process died after the bind's commit, before the move: the file is still flat.
      renameSync(join(store.dir, row.fileName), join(store.dir, row.fileName.split("/")[1]!));
      // An orphan in another thread's folder, and an empty folder.
      mkdirSync(join(store.dir, THREAD_B), { recursive: true });
      writeFileSync(join(store.dir, THREAD_B, "orphan.txt"), "x");
      mkdirSync(join(store.dir, "a1b2c3d4-0000-4000-8000-0000000000ff"));
      return { id, fileName: row.fileName };
    }),
  );
  const out = await run(
    dataDir,
    Effect.gen(function* () {
      const store = yield* AttachmentStore;
      yield* store.collectGarbage;
      return { dir: store.dir, row: Option.getOrThrow(yield* Attachments.get(id)) };
    }),
  );
  expect(out.row.fileName).toBe(fileName);
  expect(readFileSync(join(out.dir, fileName), "utf8")).toBe("kept\n");
  expect(existsSync(join(out.dir, THREAD_B))).toBe(false);
  expect(existsSync(join(out.dir, "a1b2c3d4-0000-4000-8000-0000000000ff"))).toBe(false);
});

test("the thread's document budget counts earlier turns' PDFs: one past it goes as a path", async () => {
  const dataDir = freshDir();
  const first = 7_000_000;
  const second = 6_000_000;
  expect(first + second).toBeGreaterThan(PDF_DOCUMENT_THREAD_BYTES);
  const out = await run(
    dataDir,
    Effect.gen(function* () {
      yield* seedThreads;
      const store = yield* AttachmentStore;
      const [turn1] = yield* store.bindForTurn([yield* uploadPdf("a.pdf", first)], THREAD_A, "turn-1");
      const [turn2] = yield* store.bindForTurn([yield* uploadPdf("b.pdf", second)], THREAD_A, "turn-2");
      // Another thread's budget is its own.
      const [other] = yield* store.bindForTurn([yield* uploadPdf("c.pdf", second)], THREAD_B, "turn-3");
      return { turn1: turn1!, turn2: turn2!, other: other! };
    }),
  );
  expect(out.turn1.inline).toBe(true);
  expect(out.turn2.inline).toBe(false);
  expect(out.other.inline).toBe(true);
});
