import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import {
  FILE_CAP_PARAM,
  FILES_PATH,
  type MediaGrant,
  type MediaKind,
  type MediaMime,
  type MediaSource,
  DbError,
  MediaUnavailable,
  type MediaUnavailableReason,
  NotFound,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { MAX_GRANTS } from "../config.js";
import * as Attachments from "../db/attachments.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { isInsideDir, physicalPath } from "../fs/physical-path.js";
import { AttachmentStore } from "./attachment-store.js";
import { SNIFF_BYTES, sniffHead } from "./sniff.js";

/** 256 random bits per capability. */
const CAP_BYTES = 32;
/** Fixed text: the raw error never reaches the client or the log. */
const DB_MESSAGE = "A database error occurred.";
/** Opened read-only, and never through a symlink in the last component. */
export const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW;

/** What a capability lets `/files` serve: one inode at one path, of one sniffed type. */
export interface GrantEntry {
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly mime: MediaMime;
  readonly kind: MediaKind;
}

interface Stored {
  readonly digest: Buffer;
  /** Kept so the same file reuses its capability; never logged. */
  readonly cap: string;
  readonly identity: string;
  entry: GrantEntry;
}

export interface MediaGrantsShape {
  readonly grant: (
    source: MediaSource,
  ) => Effect.Effect<MediaGrant, MediaUnavailable | NotFound | DbError>;
  readonly lookup: (cap: string) => Option.Option<GrantEntry>;
}

/**
 * Capabilities for media files, in memory only: they die with the process. Roots are
 * only the thread's cwd and the attachments dir. A DB failure is a typed DbError.
 */
export class MediaGrants extends Context.Service<MediaGrants, MediaGrantsShape>()(
  "aftermath/MediaGrants",
) {}

const digestOf = (cap: string): Buffer => createHash("sha256").update(cap).digest();

const unavailable = (reason: MediaUnavailableReason) =>
  Effect.fail(new MediaUnavailable({ reason }));

/** The sniffed type and identity of a regular file, read through a no-follow fd. */
const inspect = (realPath: string) =>
  Effect.promise(async () => {
    let handle;
    try {
      handle = await open(realPath, OPEN_FLAGS);
    } catch {
      return null;
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      const head = new Uint8Array(Math.min(SNIFF_BYTES, stats.size));
      const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
      const sniffed = await sniffHead(head.subarray(0, bytesRead));
      return { dev: stats.dev, ino: stats.ino, size: stats.size, sniffed };
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => undefined);
    }
  });

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

export const mediaGrantsLayer = Layer.effect(
  MediaGrants,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const store = yield* AttachmentStore;

    /** Insertion order is recency: the first key is the least recently used. */
    const byDigest = new Map<string, Stored>();
    const byIdentity = new Map<string, Stored>();

    const touch = (key: string, stored: Stored) => {
      byDigest.delete(key);
      byDigest.set(key, stored);
    };

    const remember = (entry: GrantEntry): string => {
      const identity = `${entry.dev}:${entry.ino}:${entry.realPath}`;
      const existing = byIdentity.get(identity);
      if (existing !== undefined) {
        existing.entry = entry;
        touch(existing.digest.toString("hex"), existing);
        return existing.cap;
      }
      const cap = randomBytes(CAP_BYTES).toString("base64url");
      const digest = digestOf(cap);
      const stored: Stored = { digest, cap, identity, entry };
      byDigest.set(digest.toString("hex"), stored);
      byIdentity.set(identity, stored);
      while (byDigest.size > MAX_GRANTS) {
        const oldest = byDigest.keys().next();
        if (oldest.done === true) break;
        const evicted = byDigest.get(oldest.value);
        byDigest.delete(oldest.value);
        if (evicted !== undefined) byIdentity.delete(evicted.identity);
      }
      return cap;
    };

    const lookup = (cap: string): Option.Option<GrantEntry> => {
      const digest = digestOf(cap);
      const key = digest.toString("hex");
      const stored = byDigest.get(key);
      if (stored === undefined || !timingSafeEqual(stored.digest, digest)) return Option.none();
      touch(key, stored);
      return Option.some(stored.entry);
    };

    /** Resolves, confines, checks and sniffs one candidate path; grants it on success. */
    const judge = (candidate: string, roots: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        let realPath: string;
        try {
          realPath = physicalPath(candidate);
        } catch {
          // The resolver fails closed (a loop, `..` after a missing part): treat as outside.
          return yield* unavailable("outside-roots");
        }
        if (!roots.some((root) => isInsideDir(root, realPath))) {
          return yield* unavailable("outside-roots");
        }
        const isFile = yield* Effect.promise(() =>
          lstat(realPath).then(
            (s) => s.isFile(),
            () => false,
          ),
        );
        if (!isFile) return yield* unavailable("not-found");
        const found = yield* inspect(realPath);
        if (found === null) return yield* unavailable("not-found");
        if (found.sniffed === null) return yield* unavailable("not-media");
        const { mime, kind } = found.sniffed;
        const cap = remember({ realPath, dev: found.dev, ino: found.ino, mime, kind });
        const grant: MediaGrant = {
          url: `${FILES_PATH}?${FILE_CAP_PARAM}=${cap}`,
          mime,
          kind,
          size: found.size,
        };
        return grant;
      });

    const realRoot = (path: string): string | null => {
      try {
        return physicalPath(path);
      } catch {
        return null;
      }
    };

    const grant: MediaGrantsShape["grant"] = (source) =>
      Effect.gen(function* () {
        if (source.kind === "attachment") {
          const row = yield* Attachments.get(source.attachmentId).pipe(withDb);
          if (Option.isNone(row)) {
            return yield* Effect.fail(new NotFound({ what: "attachment", id: source.attachmentId }));
          }
          return yield* judge(join(store.dir, row.value.fileName), [store.dir]);
        }
        const thread = yield* Threads.get(source.threadId).pipe(withDb);
        if (Option.isNone(thread)) {
          return yield* Effect.fail(new NotFound({ what: "thread", id: source.threadId }));
        }
        const project = yield* Projects.get(thread.value.projectId).pipe(withDb);
        if (Option.isNone(project)) {
          return yield* Effect.fail(new NotFound({ what: "project", id: thread.value.projectId }));
        }
        const cwd = project.value.path;
        // Joined by hand, not `resolve`d: `..` is applied physically, after symlinks.
        const candidate = isAbsolute(source.path) ? source.path : `${cwd}${sep}${source.path}`;
        const roots = [realRoot(cwd), store.dir].filter((root): root is string => root !== null);
        return yield* judge(candidate, roots);
      }).pipe(
        Effect.catchDefect(() =>
          log("media grant failed (database)").pipe(
            Effect.andThen(Effect.fail(new DbError({ message: DB_MESSAGE }))),
          ),
        ),
        Effect.tapError((error) =>
          log(
            `media grant refused: ${error._tag === "MediaUnavailable" ? error.reason : error._tag}`,
          ),
        ),
      );

    return MediaGrants.of({ grant, lookup });
  }),
);
