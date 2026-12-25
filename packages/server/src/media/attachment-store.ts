import { randomUUID } from "node:crypto";
import { chmodSync, constants, mkdirSync, realpathSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  ATTACHMENT_DEFAULTS,
  ATTACHMENT_NAME_MAX,
  ATTACHMENT_PREVIEW_BYTES,
  type AttachmentKind,
  type AttachmentPrefs,
  AttachmentRejected,
  type AttachmentRef,
  type AttachmentRejectedReason,
  type AttachmentSecretHit,
  DbError,
  MAX_ATTACHMENTS_PER_MESSAGE,
  PDF_DOCUMENT_MAX_BYTES,
  PDF_DOCUMENT_MAX_PAGES,
  PDF_DOCUMENT_THREAD_BYTES,
  StorageError,
  type StoredAttachmentRef,
  type TurnAttachment,
  UPLOAD_CHUNK_BYTES,
  attachmentMaxBytes,
  declaredKindOf,
  isMediaKind,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import {
  ATTACHMENTS_DIR,
  MAX_PENDING_UPLOAD_BYTES,
  MAX_PENDING_UPLOADS,
  PARTIAL_DIR,
  PENDING_TTL_MS,
  UPLOAD_IDLE_MS,
  attachmentThreadFolder,
} from "../config.js";
import * as Attachments from "../db/attachments.js";
import { findSecrets } from "../kanban/diff-gates.js";
import { SNIFF_BYTES, classifyHead, looksLikeText, pdfPageCount } from "./sniff.js";

/** A PDF whose pages cannot be counted (compressed object streams) is sent as a document only up to this size. */
const PDF_UNCOUNTED_DOCUMENT_BYTES = 4_194_304;
/** At most this many secret hits are reported for one file. */
const SECRET_HITS_MAX = 5;

/** The secrets in a text, masked, each kind and mask once, at most `SECRET_HITS_MAX`. */
export const secretsIn = (text: string): ReadonlyArray<AttachmentSecretHit> => {
  const seen = new Set<string>();
  const out: AttachmentSecretHit[] = [];
  for (const line of text.split("\n")) {
    for (const hit of findSecrets(line)) {
      const key = `${hit.kind}\u0000${hit.masked}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(hit);
      if (out.length >= SECRET_HITS_MAX) return out;
    }
  }
  return out;
};

/**
 * Whether a stored attachment goes into the prompt itself (`TurnAttachment.inline`): an image
 * always; a text file within the inline cap whose whole content reads as text; a PDF within the
 * document limits. Read failures answer false: the file then goes as a path.
 */
export const inlineFor = async (
  kind: string,
  size: number,
  path: string,
  prefs: AttachmentPrefs,
): Promise<boolean> => {
  try {
    if (kind === "image") return true;
    if (kind === "text") {
      if (size > prefs.textInlineMaxBytes) return false;
      return looksLikeText(new Uint8Array(await readFile(path)), false);
    }
    if (kind === "pdf") {
      if (size > PDF_DOCUMENT_MAX_BYTES) return false;
      const pages = pdfPageCount(new Uint8Array(await readFile(path)));
      return pages === 0 ? size <= PDF_UNCOUNTED_DOCUMENT_BYTES : pages <= PDF_DOCUMENT_MAX_PAGES;
    }
    return false;
  } catch {
    return false;
  }
};

/** Owner-only: nobody else on the machine may list or read the attachments. */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
/** Fixed text (never a path or a name): what a client and the log see of a filesystem failure. */
const STORAGE_MESSAGE = "A storage error occurred.";
const DB_MESSAGE = "A database error occurred.";
/** Read-only, no final symlink, non-blocking (a FIFO opens at once and fails `isFile()`). */
const READ_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
/** At most one upload-limit refusal log line per this interval; the rest are counted. */
const LIMIT_LOG_INTERVAL_MS = 1_000;
/** Used when nothing printable is left of a name. */
const FALLBACK_NAME = "attachment";
// C0 controls (NUL included), DEL and C1 controls.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/** No control characters, at most `ATTACHMENT_NAME_MAX` UTF-16 units, never a split pair. */
const cleanName = (raw: string): string => {
  let name = "";
  for (const point of raw.replace(CONTROL_CHARS, "")) {
    if (name.length + point.length > ATTACHMENT_NAME_MAX) break;
    name += point;
  }
  return name.trim() === "" ? FALLBACK_NAME : name;
};

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const errorCode = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "unknown";

/** A filesystem promise as a typed StorageError; only the error code is logged. */
const storage = <A>(what: string, run: () => Promise<A>): Effect.Effect<A, StorageError> =>
  Effect.tryPromise({ try: run, catch: errorCode }).pipe(
    Effect.catch((code) =>
      log(`attachment ${what} failed: ${code}`).pipe(
        Effect.andThen(Effect.fail(new StorageError({ message: STORAGE_MESSAGE }))),
      ),
    ),
  );

/** Best effort: a missing file is fine, any other failure is left for the next boot's GC. */
const removeQuietly = (path: string): Promise<boolean> =>
  unlink(path).then(
    () => true,
    () => false,
  );

const rejected = (
  reason: AttachmentRejectedReason,
  kind: AttachmentKind | null,
  attachmentId?: string,
  maxBytes?: number,
): AttachmentRejected =>
  new AttachmentRejected({
    reason,
    kind,
    ...(attachmentId === undefined ? {} : { attachmentId }),
    ...(maxBytes === undefined ? {} : { maxBytes }),
  });

interface Upload {
  readonly id: string;
  readonly name: string;
  /** The declared kind (`declaredKindOf`): the commit judges the bytes against it. */
  readonly kind: AttachmentKind;
  readonly size: number;
  readonly partialPath: string;
  /** The RPC connection that began it; its close drops the upload and frees the slot. */
  readonly clientId: number;
  /** Remote access: the uploader's remote account; null for this Mac's own window. */
  readonly accountId: string | null;
  received: number;
  /** One operation at a time per upload: chunks never interleave with a commit. */
  readonly lock: Semaphore.Semaphore;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface AttachmentStoreShape {
  /** Realpath of `<dataDir>/attachments`. */
  readonly dir: string;
  readonly begin: (p: {
    readonly name: string;
    readonly mime: string;
    readonly size: number;
    readonly clientId: number;
    /** Remote access: the uploader's remote account (recorded on the row); null for this Mac's window. */
    readonly accountId?: string | null;
  }) => Effect.Effect<{ readonly attachmentId: string }, AttachmentRejected | StorageError>;
  /** Drops every in-progress upload the closed RPC connection began. */
  readonly dropClient: (clientId: number) => Effect.Effect<void>;
  readonly append: (p: {
    readonly attachmentId: string;
    readonly offset: number;
    readonly bytes: Uint8Array;
  }) => Effect.Effect<void, AttachmentRejected | StorageError>;
  readonly commit: (
    attachmentId: string,
  ) => Effect.Effect<AttachmentRef, AttachmentRejected | StorageError | DbError>;
  readonly discard: (attachmentId: string) => Effect.Effect<void, StorageError>;
  /**
   * Validates and binds pending attachments to a turn, atomically. Ids are de-duplicated
   * (first wins) before the limit applies. Nothing is bound when any id is rejected.
   */
  readonly bindForTurn: (
    ids: ReadonlyArray<string>,
    threadId: string,
    turnId: string,
    /** Ids already sent in this thread that go again (an edited message's own): they stay bound as they are. */
    resent?: ReadonlySet<string>,
  ) => Effect.Effect<ReadonlyArray<TurnAttachment>, AttachmentRejected>;
  /**
   * `bindForTurn`'s checks without the bind (a queued message's attachments stay pending until it
   * is sent): de-duplicated, at most the limit, each one known and pending. Their refs, in order.
   */
  readonly checkPending: (
    ids: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<StoredAttachmentRef & { readonly kind: AttachmentKind }>, AttachmentRejected>;
  /** Returns a turn's attachments to pending: the turn they were bound to never started. */
  readonly unbindTurn: (turnId: string) => Effect.Effect<void>;
  /** Boot only, before the listener: partial uploads, expired pending rows, orphan files. */
  readonly collectGarbage: Effect.Effect<number>;
  /** A text attachment's first `ATTACHMENT_PREVIEW_BYTES`; `not-text` for any other kind. */
  readonly preview: (
    attachmentId: string,
  ) => Effect.Effect<
    { readonly text: string; readonly truncated: boolean } | "unknown" | "not-text" | "missing"
  >;
  /** A stored attachment's file path; None when unknown. */
  readonly pathOf: (attachmentId: string) => Effect.Effect<Option.Option<string>>;
  /** Diagnostics: in-progress uploads held. */
  readonly uploadCount: () => number;
  /**
   * Remote access: who uploaded `attachmentId` (in progress or stored): `Some(accountId)`, `Some(null)`
   * for this Mac's own window, `None` when there is no such attachment.
   */
  readonly uploaderOf: (attachmentId: string) => Effect.Effect<Option.Option<string | null>>;
}

/** Attachment uploads and their files. DB failures in `discard`/`bind` surface as defects. */
export class AttachmentStore extends Context.Service<AttachmentStore, AttachmentStoreShape>()(
  "aftermath/AttachmentStore",
) {}

/**
 * Where an attachment sent in `threadId` is stored, relative to the store dir: its thread's folder,
 * `<threadFolder>/<id>.<ext>`. An id that is no safe folder name keeps the file where it is.
 */
export const boundFileName = (threadId: string, fileName: string): string => {
  const folder = attachmentThreadFolder(threadId);
  return folder === null ? fileName : `${folder}/${basename(fileName)}`;
};

const ensureDir = (path: string): string => {
  mkdirSync(path, { recursive: true, mode: DIR_MODE });
  chmodSync(path, DIR_MODE);
  return realpathSync.native(path);
};

/** `prefs`: the owner's caps, read on every upload and bind (Settings may change them at any time). */
export const attachmentStoreLayer = (dataDir: string, prefs: () => AttachmentPrefs = () => ATTACHMENT_DEFAULTS) =>
  Layer.effect(
    AttachmentStore,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const sql = Context.get(db, SqlClient.SqlClient);
      const withDb = Effect.provideContext(db);

      const dir = yield* Effect.try({
        try: () => ensureDir(join(dataDir, ATTACHMENTS_DIR)),
        catch: (cause) => new Error(`attachments dir: ${errorCode(cause)}`),
      });
      const partialDir = yield* Effect.try({
        try: () => ensureDir(join(dir, PARTIAL_DIR)),
        catch: (cause) => new Error(`partial uploads dir: ${errorCode(cause)}`),
      });

      const uploads = new Map<string, Upload>();

      /** Moves a stored file between two names relative to `dir` (its folder made `0700`); false on failure. */
      const moveFile = async (from: string, to: string): Promise<boolean> => {
        try {
          const target = join(dir, to);
          await mkdir(dirname(target), { recursive: true, mode: DIR_MODE });
          await rename(join(dir, from), target);
          return true;
        } catch {
          return false;
        }
      };

      // A Begin loop past the limits must not flood stderr: one line per interval at most.
      let lastLimitLogAt = 0;
      let suppressedLimits = 0;
      const logLimit = (what: string) =>
        Effect.suspend(() => {
          const now = Date.now();
          if (now - lastLimitLogAt < LIMIT_LOG_INTERVAL_MS) {
            suppressedLimits += 1;
            return Effect.void;
          }
          const suppressed = suppressedLimits;
          lastLimitLogAt = now;
          suppressedLimits = 0;
          return log(
            `upload refused: ${what}${suppressed > 0 ? ` (${suppressed} more suppressed)` : ""}`,
          );
        });

      const drop = (upload: Upload): Promise<boolean> => {
        if (upload.timer !== undefined) clearTimeout(upload.timer);
        if (uploads.get(upload.id) === upload) uploads.delete(upload.id);
        return removeQuietly(upload.partialPath);
      };

      const armIdleTimer = (upload: Upload) => {
        if (upload.timer !== undefined) clearTimeout(upload.timer);
        upload.timer = setTimeout(() => {
          void drop(upload).then(() => console.error(`[server] upload ${upload.id} dropped: idle`));
        }, UPLOAD_IDLE_MS);
        upload.timer.unref();
      };

      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const upload of uploads.values()) {
            if (upload.timer !== undefined) clearTimeout(upload.timer);
          }
          uploads.clear();
        }),
      );

      /** A rejection on a known upload ends it: the client starts over with a new Begin. */
      const reject = (upload: Upload, reason: AttachmentRejectedReason, kind: AttachmentKind | null, maxBytes?: number) =>
        Effect.promise(() => drop(upload)).pipe(
          Effect.andThen(log(`upload ${upload.id} rejected: ${reason}`)),
          Effect.andThen(Effect.fail(rejected(reason, kind, upload.id, maxBytes))),
        );

      const withUpload = <A, E>(
        attachmentId: string,
        f: (upload: Upload) => Effect.Effect<A, E>,
      ): Effect.Effect<A, E | AttachmentRejected> =>
        Effect.suspend((): Effect.Effect<A, E | AttachmentRejected> => {
          const upload = uploads.get(attachmentId);
          if (upload === undefined) {
            return Effect.fail(rejected("unknown", null, attachmentId));
          }
          return Semaphore.withPermit(
            upload.lock,
            Effect.suspend((): Effect.Effect<A, E | AttachmentRejected> =>
              // Dropped (idle, discarded, rejected) while this call waited for the lock.
              uploads.get(attachmentId) === upload
                ? f(upload)
                : Effect.fail(rejected("unknown", null, attachmentId)),
            ),
          );
        });

      const begin: AttachmentStoreShape["begin"] = ({ name, mime, size, clientId, accountId }) =>
        Effect.gen(function* () {
          // Any file (owner request 2026-12-10): the declared type and name pick the cap only.
          const kind = declaredKindOf(mime, name);
          const max = attachmentMaxBytes(kind, prefs());
          if (size > max) return yield* Effect.fail(rejected("too-large", kind, undefined, max));
          // Bounds what a token holder can park on disk before the idle drop or the next boot.
          if (uploads.size >= MAX_PENDING_UPLOADS) {
            yield* logLimit("too many uploads in progress");
            return yield* Effect.fail(rejected("too-many", kind));
          }
          let declared = size;
          for (const pending of uploads.values()) declared += pending.size;
          if (declared > MAX_PENDING_UPLOAD_BYTES) {
            yield* logLimit("in-progress bytes over the limit");
            // An in-progress limit, not this file's size: "too-large" would blame the file.
            return yield* Effect.fail(rejected("too-many", kind));
          }
          const id = randomUUID();
          const partialPath = join(partialDir, id);
          yield* storage("begin", () => writeFile(partialPath, new Uint8Array(0), { flag: "wx", mode: FILE_MODE }));
          const upload: Upload = {
            id,
            name: cleanName(name),
            kind,
            size,
            partialPath,
            clientId,
            accountId: accountId ?? null,
            received: 0,
            lock: Semaphore.makeUnsafe(1),
            timer: undefined,
          };
          uploads.set(id, upload);
          armIdleTimer(upload);
          yield* log(`upload ${id} begun: ${kind}, ${size} bytes`);
          return { attachmentId: id };
        });

      const append: AttachmentStoreShape["append"] = ({ attachmentId, offset, bytes }) =>
        withUpload(attachmentId, (upload) =>
          Effect.gen(function* () {
            if (offset !== upload.received) return yield* reject(upload, "unknown", upload.kind);
            if (bytes.byteLength > UPLOAD_CHUNK_BYTES || upload.received + bytes.byteLength > upload.size) {
              return yield* reject(upload, "too-large", upload.kind);
            }
            yield* storage("append", () => appendFile(upload.partialPath, bytes)).pipe(
              Effect.tapError(() => Effect.promise(() => drop(upload))),
            );
            upload.received += bytes.byteLength;
            armIdleTimer(upload);
          }),
        );

      /** The head of the partial file, read from its open fd, plus the size on disk. */
      const readHead = (path: string) =>
        storage("read", async () => {
          const handle = await open(path, READ_FLAGS);
          try {
            const stats = await handle.stat();
            if (!stats.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
            const head = new Uint8Array(Math.min(SNIFF_BYTES, stats.size));
            const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
            return { head: head.subarray(0, bytesRead), size: stats.size };
          } finally {
            await handle.close();
          }
        });

      const commit: AttachmentStoreShape["commit"] = (attachmentId) =>
        withUpload(attachmentId, (upload) =>
          Effect.gen(function* () {
            if (upload.received !== upload.size) return yield* reject(upload, "incomplete", upload.kind);
            const { head, size } = yield* readHead(upload.partialPath).pipe(
              Effect.tapError(() => Effect.promise(() => drop(upload))),
            );
            if (size !== upload.size) return yield* reject(upload, "incomplete", upload.kind);
            const sniffed = yield* Effect.promise(() => classifyHead(head, upload.name, size > head.byteLength));
            // Declared an image and found a video (or the other way): refused, as before. Declared
            // media whose bytes are something else (a PDF or text the OS tagged image/png) is
            // whatever the bytes say: any file attaches, judged by its content.
            if (isMediaKind(upload.kind) && isMediaKind(sniffed.kind) && sniffed.kind !== upload.kind) {
              return yield* reject(upload, "type-mismatch", sniffed.kind);
            }
            // Otherwise the bytes decide the kind, and so the cap (a "file" that is really a PDF).
            const max = attachmentMaxBytes(sniffed.kind, prefs());
            if (upload.size > max) return yield* reject(upload, "too-large", sniffed.kind, max);
            // A text file that will be inlined is scanned for secrets: the composer warns before it goes.
            const secrets =
              sniffed.kind === "text" && upload.size <= prefs().textInlineMaxBytes
                ? yield* storage("scan", () => readFile(upload.partialPath, "utf8")).pipe(
                    Effect.map(secretsIn),
                    Effect.tapError(() => Effect.promise(() => drop(upload))),
                  )
                : [];

            const fileName = `${upload.id}.${sniffed.ext}`;
            const finalPath = join(dir, fileName);
            yield* storage("commit", () => rename(upload.partialPath, finalPath)).pipe(
              Effect.tapError(() => Effect.promise(() => drop(upload))),
            );
            if (upload.timer !== undefined) clearTimeout(upload.timer);
            uploads.delete(upload.id);
            const ref: AttachmentRef = {
              id: upload.id,
              name: upload.name,
              mime: sniffed.mime,
              kind: sniffed.kind,
              size: upload.size,
            };
            yield* Attachments.insertPending({ ...ref, fileName, accountId: upload.accountId }).pipe(
              withDb,
              Effect.catchDefect(() =>
                Effect.promise(() => removeQuietly(finalPath)).pipe(
                  Effect.andThen(log(`upload ${upload.id} commit failed (database)`)),
                  Effect.andThen(Effect.fail(new DbError({ message: DB_MESSAGE }))),
                ),
              ),
            );
            yield* log(`upload ${upload.id} committed: ${sniffed.kind}, ${upload.size} bytes`);
            return secrets.length === 0 ? ref : { ...ref, secrets };
          }),
        );

      const discard: AttachmentStoreShape["discard"] = (attachmentId) =>
        Effect.gen(function* () {
          const upload = uploads.get(attachmentId);
          if (upload !== undefined) {
            yield* Effect.promise(() => drop(upload));
            yield* log(`upload ${attachmentId} discarded`);
            return;
          }
          const row = yield* Attachments.get(attachmentId).pipe(withDb);
          // Unknown or already sent: nothing to do.
          if (Option.isNone(row) || row.value.threadId !== null) return;
          // Row first: a file left behind is an orphan the next boot collects.
          yield* Attachments.remove(attachmentId).pipe(withDb);
          yield* storage("discard", () => unlink(join(dir, row.value.fileName))).pipe(
            Effect.catch(() => Effect.void),
          );
          yield* log(`attachment ${attachmentId} discarded`);
        });

      const bindForTurn: AttachmentStoreShape["bindForTurn"] = (ids, threadId, turnId, resent) =>
        Effect.gen(function* () {
          const unique = [...new Set(ids)];
          if (unique.length === 0) return [];
          if (unique.length > MAX_ATTACHMENTS_PER_MESSAGE) {
            return yield* Effect.fail(rejected("too-many", null));
          }
          // The transaction holds the database's one write lock, so no other send can bind
          // the same rows between the check and the update.
          const { rows, priorDocuments } = yield* sql.withTransaction(
            Effect.gen(function* () {
              const found: Array<{ readonly row: Attachments.AttachmentRow; readonly from: string }> = [];
              // Read before the bind: this turn's own PDFs are not "earlier" ones.
              const priorDocuments = yield* Attachments.threadDocumentBytes(threadId, PDF_DOCUMENT_MAX_BYTES);
              for (const id of unique) {
                const row = yield* Attachments.get(id);
                if (Option.isNone(row)) return yield* Effect.fail(rejected("unknown", null, id));
                if (row.value.threadId !== null) {
                  if (row.value.threadId === threadId && resent?.has(id) === true) {
                    found.push({ row: row.value, from: row.value.fileName });
                    continue;
                  }
                  return yield* Effect.fail(rejected("already-sent", row.value.kind, id));
                }
                found.push({ row: { ...row.value, fileName: boundFileName(threadId, row.value.fileName) }, from: row.value.fileName });
              }
              yield* Attachments.bind(unique, threadId, turnId);
              // Follow-ups 5.3: the row keeps naming the file where it is until the move below
              // succeeds, so a read by id never names a file not there yet, and a failed move leaves
              // a row that still finds it. A crash between leaves a bound row with its flat name:
              // the boot sweep (`reconcileFolders`) moves it into place.
              return { rows: found, priorDocuments };
            }),
          ).pipe(
            Effect.catchTag("SqlError", (error) => Effect.die(error)),
            withDb,
          );
          // Into the thread's own folder, the only part of the store its sandboxed turns may read.
          // The row's name follows the file once it is there; a failed move keeps the name it has.
          const placed: Attachments.AttachmentRow[] = [];
          for (const { row, from } of rows) {
            if (row.fileName === from) {
              placed.push(row);
              continue;
            }
            const moved = yield* Effect.promise(() => moveFile(from, row.fileName));
            if (moved) {
              yield* Attachments.setFileName(row.id, row.fileName).pipe(withDb);
              placed.push(row);
            } else {
              yield* log(`attachment ${row.id} not moved into its thread folder`);
              placed.push({ ...row, fileName: from });
            }
          }
          const caps = prefs();
          // The thread's document budget: the CLI re-sends every earlier document with each request.
          let documentBytes = priorDocuments;
          return yield* Effect.forEach(placed, (row) =>
            Effect.promise(async (): Promise<TurnAttachment> => {
              const path = join(dir, row.fileName);
              let inline = await inlineFor(row.kind, row.size, path, caps);
              if (inline && row.kind === "pdf") {
                inline = documentBytes + row.size <= PDF_DOCUMENT_THREAD_BYTES;
                if (inline) documentBytes += row.size;
              }
              return { id: row.id, name: row.name, mime: row.mime, kind: row.kind, size: row.size, path, inline };
            }),
          );
        });

      const checkPending: AttachmentStoreShape["checkPending"] = (ids) =>
        Effect.gen(function* () {
          const unique = [...new Set(ids)];
          if (unique.length > MAX_ATTACHMENTS_PER_MESSAGE) {
            return yield* Effect.fail(rejected("too-many", null));
          }
          const refs: Array<StoredAttachmentRef & { readonly kind: AttachmentKind }> = [];
          for (const id of unique) {
            const row = yield* Attachments.get(id).pipe(withDb);
            if (Option.isNone(row)) return yield* Effect.fail(rejected("unknown", null, id));
            if (row.value.threadId !== null) return yield* Effect.fail(rejected("already-sent", row.value.kind, id));
            const { name, mime, kind, size } = row.value;
            refs.push({ id, name, mime, kind, size });
          }
          return refs;
        });

      const pathOf: AttachmentStoreShape["pathOf"] = (attachmentId) =>
        Attachments.get(attachmentId).pipe(
          withDb,
          Effect.map(Option.map((row) => join(dir, row.fileName))),
        );

      const preview: AttachmentStoreShape["preview"] = (attachmentId) =>
        Effect.gen(function* () {
          const row = yield* Attachments.get(attachmentId).pipe(withDb);
          if (Option.isNone(row)) return "unknown" as const;
          if (row.value.kind !== "text") return "not-text" as const;
          const path = join(dir, row.value.fileName);
          const read = yield* Effect.promise(async () => {
            try {
              const handle = await open(path, READ_FLAGS);
              try {
                const buf = new Uint8Array(ATTACHMENT_PREVIEW_BYTES);
                const { bytesRead } = await handle.read(buf, 0, buf.byteLength, 0);
                return { bytes: buf.subarray(0, bytesRead) };
              } finally {
                await handle.close();
              }
            } catch {
              return null;
            }
          });
          if (read === null) return "missing" as const;
          return {
            // A sequence cut at the end decodes as one replacement character; nothing else is lost.
            text: new TextDecoder("utf-8").decode(read.bytes),
            truncated: row.value.size > read.bytes.byteLength,
          };
        });

      const dropClient: AttachmentStoreShape["dropClient"] = (clientId) =>
        Effect.suspend(() => {
          const owned = [...uploads.values()].filter((upload) => upload.clientId === clientId);
          if (owned.length === 0) return Effect.void;
          return Effect.promise(() => Promise.all(owned.map(drop))).pipe(
            Effect.andThen(log(`dropped ${owned.length} upload(s): connection closed`)),
          );
        });

      const unbindTurn: AttachmentStoreShape["unbindTurn"] = (turnId) =>
        sql`UPDATE attachments SET thread_id = NULL, turn_id = NULL WHERE turn_id = ${turnId}`.pipe(
          Effect.asVoid,
          Effect.orDie,
        );

      const isFileAt = (name: string): Promise<boolean> =>
        lstat(join(dir, name)).then(
          (s) => s.isFile(),
          () => false,
        );

      /**
       * Boot: every sent attachment into its thread's folder. A row bound while files sat flat (before
       * per-thread folders) has its file moved and its name updated; a row that already names its
       * folder while its file is still flat (the process died between the bind and its move) gets the
       * file moved. Returns how many files moved.
       */
      const reconcileFolders: Effect.Effect<number> = Effect.gen(function* () {
        // Read top-level flat files once so already-migrated rows never trigger O(N) `lstat` syscalls.
        const topEntries = yield* Effect.promise(() =>
          readdir(dir, { withFileTypes: true }).catch(() => [] as ReadonlyArray<import("node:fs").Dirent>),
        );
        const flatFiles = new Set<string>();
        for (const e of topEntries) if (e.isFile()) flatFiles.add(e.name);

        let moved = 0;
        for (const row of yield* Attachments.listPlacements().pipe(withDb)) {
          const want = row.threadId === null ? row.fileName : boundFileName(row.threadId, row.fileName);
          const from = want !== row.fileName ? row.fileName : basename(row.fileName);
          if (from === want) continue;
          if (!flatFiles.has(from) && want === row.fileName) continue;
          if (!(yield* Effect.promise(() => isFileAt(want))) && (yield* Effect.promise(() => isFileAt(from)))) {
            if (yield* Effect.promise(() => moveFile(from, want))) moved += 1;
          }
          // The name follows the file only once it is in place: a failed move keeps the row pointing at it.
          if (want !== row.fileName && (yield* Effect.promise(() => isFileAt(want)))) {
            yield* Attachments.setFileName(row.id, want).pipe(withDb);
          }
        }
        return moved;
      });

      const collectGarbage: Effect.Effect<number> = Effect.gen(function* () {
        let collected = 0;
        const count = (removed: boolean) => {
          if (removed) collected += 1;
        };

        const partials = yield* Effect.promise(() => readdir(partialDir).catch(() => [] as string[]));
        yield* Effect.forEach(
          partials,
          (entry) =>
            Effect.promise(() =>
              rm(join(partialDir, entry), { recursive: true, force: true }).then(
                () => true,
                () => false,
              ),
            ).pipe(Effect.tap((removed) => Effect.sync(() => count(removed)))),
          { concurrency: 16, discard: true },
        );

        // A bind whose turn never got its user-message (the process died, or the unbind
        // failed, between the bind and the append): those rows go back to pending, so they
        // can be sent again or expire below.
        const orphanedBinds = yield* sql`UPDATE attachments SET thread_id = NULL, turn_id = NULL
          WHERE thread_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM messages
            WHERE messages.thread_id = attachments.thread_id
              AND messages.turn_id = attachments.turn_id
              AND messages.type = 'user-message'
          ) RETURNING id`.pipe(Effect.orDie);
        if (orphanedBinds.length > 0) {
          yield* log(`returned ${orphanedBinds.length} attachment(s) to pending`);
        }

        const moved = yield* reconcileFolders;
        if (moved > 0) yield* log(`moved ${moved} attachment(s) into their thread folder`);

        const cutoff = new Date(Date.now() - PENDING_TTL_MS).toISOString();
        const expired = yield* Attachments.pendingOlderThan(cutoff).pipe(withDb);
        for (const row of expired) {
          // A card image linked since the read above is left alone (file and row).
          const deleted = yield* Attachments.removeUnlinkedPending(row.id).pipe(withDb);
          if (!deleted) continue;
          count(yield* Effect.promise(() => removeQuietly(join(dir, row.fileName))));
        }

        const known = new Set(yield* Attachments.listFileNames().pipe(withDb));
        const entries = yield* Effect.promise(() =>
          readdir(dir, { withFileTypes: true }).catch(() => [] as ReadonlyArray<import("node:fs").Dirent>),
        );
        yield* Effect.forEach(
          entries,
          (entry) =>
            Effect.gen(function* () {
              const name = entry.name;
              if (name === PARTIAL_DIR || known.has(name)) return;
              const path = join(dir, name);
              if (entry.isDirectory()) {
                // A thread's folder: its unknown files go, then the folder itself when left empty.
                // Any other directory is left alone.
                if (attachmentThreadFolder(name) === null) return;
                const inner = yield* Effect.promise(() =>
                  readdir(path, { withFileTypes: true }).catch(() => [] as ReadonlyArray<import("node:fs").Dirent>),
                );
                let remaining = 0;
                for (const child of inner) {
                  if (known.has(`${name}/${child.name}`) || child.isDirectory()) {
                    remaining += 1;
                    continue;
                  }
                  const removed = yield* Effect.promise(() => removeQuietly(join(path, child.name)));
                  count(removed);
                  if (!removed) remaining += 1;
                }
                if (remaining === 0) {
                  yield* Effect.promise(() => rmdir(path).catch(() => undefined));
                }
                return;
              }
              count(yield* Effect.promise(() => removeQuietly(path)));
            }),
          { concurrency: 16, discard: true },
        );

        yield* log(`collected ${collected} attachment file(s)`);
        return collected;
      });

      return AttachmentStore.of({
        dir,
        begin,
        append,
        commit,
        discard,
        bindForTurn,
        checkPending,
        unbindTurn,
        collectGarbage,
        dropClient,
        preview,
        pathOf,
        uploadCount: () => uploads.size,
        uploaderOf: (attachmentId) =>
          Effect.suspend(() => {
            const upload = uploads.get(attachmentId);
            if (upload !== undefined) return Effect.succeed(Option.some(upload.accountId));
            return Attachments.uploaderOf(attachmentId).pipe(withDb, Effect.orDie);
          }),
      });
    }),
  );
