import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync, statSync } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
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
import { MAX_GRANTS, PARTIAL_DIR } from "../config.js";
import * as Attachments from "../db/attachments.js";
import * as CardRuns from "../db/card-runs.js";
import * as Threads from "../db/threads.js";
import { attachmentOwner, projectOfCard } from "../db/remote-grants.js";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import { type CapProject, capOfApp, capOfProject } from "../remote/cap-access.js";
import { excludedFor, workdirFor } from "../workdir.js";
import { AttachmentStore } from "./attachment-store.js";
import { SNIFF_BYTES, sniffHead } from "./sniff.js";

/** 256 random bits per capability. */
const CAP_BYTES = 32;
/** Fixed text: the raw error never reaches the client or the log. */
const DB_MESSAGE = "A database error occurred.";
/** At most one refused-grant log line per this interval; the rest are counted. */
const REFUSAL_LOG_INTERVAL_MS = 1_000;

/**
 * Read-only; never through a symlink in the last component; and non-blocking, so a FIFO
 * (or any other special file) opens at once and is then refused by `isFile()` instead of
 * parking a thread-pool thread until a writer appears. Regular files ignore O_NONBLOCK.
 */
export const OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/** Where a granted file may sit: inside one of `roots`, and inside none of `excluded`. */
export interface Confinement {
  readonly roots: ReadonlyArray<string>;
  readonly excluded: ReadonlyArray<string>;
}

/** What a capability lets `/files` serve: one inode at one path, of one sniffed type. */
export interface GrantEntry {
  readonly realPath: string;
  readonly dev: number;
  readonly ino: number;
  readonly mime: MediaMime;
  readonly kind: MediaKind;
  readonly confinement: Confinement;
  /**
   * Remote access, Task 12: the project the file was granted in (a thread's, a card's), or `app` for
   * an upload no chat or card holds yet (only its uploader may use it); `/files` checks it against
   * the caller's grants on every request.
   */
  readonly project: CapProject;
}

type Proof = "ok" | "outside-roots" | "not-found";

/**
 * Proves that the inode an fd holds sits at `realPath` itself, after the open. `O_NOFOLLOW`
 * guards only the last component, so a directory swapped for a symlink between the
 * resolver's check and the open would otherwise let an outside file through. Required, all
 * three: the path exists fully and is symlink-free (its native realpath is itself); it is
 * inside a root and outside every excluded dir; the inode found there is the fd's.
 * Used at grant time and again on every `/files` request.
 *
 * Policy: confinement is against *references* (a path string, `..`, a symlink, a renamed
 * or replaced inode), not against a writer of the cwd. Hardlinked or copied content inside a
 * root is served on purpose: whoever can write there (the agent included) can already place
 * any file it can read. For the same reason the open → realpath → stat double-flip window
 * (a directory flipped symlink → real → symlink between the three walks, which Node cannot
 * close without `openat`/`F_GETPATH`) is known and accepted: it gives that writer nothing it
 * does not already have deterministically. Do not "fix" either without changing this policy.
 */
export const provenAt = (
  realPath: string,
  opened: { readonly dev: number; readonly ino: number },
  confinement: Confinement,
): Proof => {
  let canon: string;
  try {
    canon = realpathSync.native(realPath);
  } catch {
    return "not-found";
  }
  if (canon !== realPath) return "outside-roots";
  if (!confinement.roots.some((root) => isInsideDir(root, canon))) return "outside-roots";
  if (confinement.excluded.some((dir) => isInsideExcluded(dir, canon))) return "outside-roots";
  let there;
  try {
    there = statSync(canon);
  } catch {
    return "not-found";
  }
  return there.dev === opened.dev && there.ino === opened.ino ? "ok" : "outside-roots";
};

interface Stored {
  /** Kept so the same file reuses its capability; never logged. */
  readonly cap: string;
  readonly key: string;
  readonly identity: string;
  entry: GrantEntry;
}

export interface MediaGrantsShape {
  readonly grant: (
    source: MediaSource,
  ) => Effect.Effect<MediaGrant, MediaUnavailable | NotFound | DbError>;
  readonly lookup: (cap: string) => Option.Option<GrantEntry>;
  /** Diagnostics: live capabilities held. */
  readonly size: () => number;
}

/**
 * Capabilities for media files, in memory only: they die with the process. Roots are
 * only the thread's cwd and the attachments dir (never its `.partial/`). A DB failure is a
 * typed DbError.
 */
export class MediaGrants extends Context.Service<MediaGrants, MediaGrantsShape>()(
  "aftermath/MediaGrants",
) {}

/**
 * The map key. Looking up the sha256 of the cap, never the cap itself, is the timing
 * defence: how long a lookup takes says nothing about how close a guess was.
 */
const keyOf = (cap: string): string => createHash("sha256").update(cap).digest("hex");

/** Who a path grant is for: the thread asking, and its project's real root. */
interface PathOwner {
  readonly threadId: string;
  readonly projectRoot: string | null;
}

const unavailable = (reason: MediaUnavailableReason) =>
  Effect.fail(new MediaUnavailable({ reason }));

type Inspected =
  | { readonly type: "refused"; readonly reason: MediaUnavailableReason }
  | {
      readonly type: "file";
      readonly dev: number;
      readonly ino: number;
      readonly size: number;
      readonly sniffed: { readonly mime: MediaMime; readonly kind: MediaKind } | null;
    };

const NOT_FOUND: Inspected = { type: "refused", reason: "not-found" };

/**
 * Opens a candidate no-follow and non-blocking, requires a regular file, proves where the
 * opened inode sits, then sniffs its head from the same fd.
 */
const inspect = (realPath: string, confinement: Confinement) =>
  Effect.promise(async (): Promise<Inspected> => {
    let handle;
    try {
      handle = await open(realPath, OPEN_FLAGS);
    } catch {
      return NOT_FOUND;
    }
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) return NOT_FOUND;
      const proof = provenAt(realPath, stats, confinement);
      if (proof !== "ok") return { type: "refused", reason: proof };
      const head = new Uint8Array(Math.min(SNIFF_BYTES, stats.size));
      const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
      const sniffed = await sniffHead(head.subarray(0, bytesRead));
      return { type: "file", dev: stats.dev, ino: stats.ino, size: stats.size, sniffed };
    } catch {
      return NOT_FOUND;
    } finally {
      await handle.close().catch(() => undefined);
    }
  });

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

/**
 * `testReportsDir`: the data dir's kept test reports (`<dataDir>/test-reports`), the one root a
 * `test-screenshot` source may be granted from. Without it such a source is always refused.
 */
export const mediaGrantsLayer = (opts: { readonly testReportsDir?: string } = {}) => Layer.effect(
  MediaGrants,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const store = yield* AttachmentStore;
    const baseExcluded = [join(store.dir, PARTIAL_DIR)];

    /** Insertion order is recency: the first key is the least recently used. */
    const byKey = new Map<string, Stored>();
    const byIdentity = new Map<string, Stored>();

    // A renderer retry loop or a hostile agent must not flood stderr.
    let lastRefusalLogAt = 0;
    let suppressedRefusals = 0;
    const logRefusal = (what: string) =>
      Effect.suspend(() => {
        const now = Date.now();
        if (now - lastRefusalLogAt < REFUSAL_LOG_INTERVAL_MS) {
          suppressedRefusals += 1;
          return Effect.void;
        }
        const suppressed = suppressedRefusals;
        lastRefusalLogAt = now;
        suppressedRefusals = 0;
        return log(
          `media grant refused: ${what}${suppressed > 0 ? ` (${suppressed} more suppressed)` : ""}`,
        );
      });

    const touch = (stored: Stored) => {
      byKey.delete(stored.key);
      byKey.set(stored.key, stored);
    };

    const remember = (entry: GrantEntry): string => {
      const identity = `${entry.dev}:${entry.ino}:${entry.realPath}`;
      const existing = byIdentity.get(identity);
      if (existing !== undefined) {
        existing.entry = entry;
        touch(existing);
        return existing.cap;
      }
      const cap = randomBytes(CAP_BYTES).toString("base64url");
      const stored: Stored = { cap, key: keyOf(cap), identity, entry };
      byKey.set(stored.key, stored);
      byIdentity.set(identity, stored);
      while (byKey.size > MAX_GRANTS) {
        const oldest = byKey.keys().next();
        if (oldest.done === true) break;
        const evicted = byKey.get(oldest.value);
        byKey.delete(oldest.value);
        if (evicted !== undefined) byIdentity.delete(evicted.identity);
      }
      return cap;
    };

    const lookup = (cap: string): Option.Option<GrantEntry> => {
      const stored = byKey.get(keyOf(cap));
      if (stored === undefined) return Option.none();
      touch(stored);
      return Option.some(stored.entry);
    };

    /** Resolves, confines, opens, proves and sniffs one candidate path; grants it on success. */
    /**
     * A path into the attachments dir (and not inside the project root) is granted only when it
     * names an attachment sent in `threadId`: one thread's output never shows another's uploads.
     */
    const ownsAttachment = (realPath: string, owner: PathOwner) =>
      Effect.gen(function* () {
        if (!isInsideDir(store.dir, realPath)) return true;
        if (owner.projectRoot !== null && isInsideDir(owner.projectRoot, realPath)) return true;
        const fileName = basename(realPath);
        const dot = fileName.lastIndexOf(".");
        if (dot <= 0) return false;
        const id = fileName.slice(0, dot);
        const row = yield* Attachments.get(id).pipe(withDb);
        // The whole stored name (`<thread>/<id>.<ext>` once sent), so the file must sit where its row says.
        return (
          Option.isSome(row) &&
          relative(store.dir, realPath).split(sep).join("/") === row.value.fileName &&
          row.value.threadId === owner.threadId
        );
      });

    const judge = (
      candidate: string,
      roots: ReadonlyArray<string>,
      project: CapProject,
      owner?: PathOwner,
      threadExcluded: ReadonlyArray<string> = [],
    ) =>
      Effect.gen(function* () {
        const excluded = [...baseExcluded, ...threadExcluded];
        const confinement: Confinement = { roots, excluded };
        let realPath: string;
        try {
          realPath = physicalPath(candidate);
        } catch {
          // The resolver fails closed (a loop, `..` after a missing part): treat as outside.
          return yield* unavailable("outside-roots");
        }
        if (
          !roots.some((root) => isInsideDir(root, realPath)) ||
          excluded.some((dir) => isInsideExcluded(dir, realPath))
        ) {
          return yield* unavailable("outside-roots");
        }
        if (owner !== undefined && !(yield* ownsAttachment(realPath, owner))) {
          return yield* unavailable("outside-roots");
        }
        // A cheap early answer; the proof after the open is what decides.
        const isFile = yield* Effect.promise(() =>
          lstat(realPath).then(
            (s) => s.isFile(),
            () => false,
          ),
        );
        if (!isFile) return yield* unavailable("not-found");
        const found = yield* inspect(realPath, confinement);
        if (found.type === "refused") return yield* unavailable(found.reason);
        if (found.sniffed === null) return yield* unavailable("not-media");
        const { mime, kind } = found.sniffed;
        const cap = remember({
          realPath,
          dev: found.dev,
          ino: found.ino,
          mime,
          kind,
          confinement,
          project,
        });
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
        return realpathSync.native(path);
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
          // Sent in a chat or added to a card: that project's; still pending: its uploader's only.
          const owner = yield* attachmentOwner(source.attachmentId).pipe(withDb);
          const ownerProject =
            owner?.threadId !== null && owner?.threadId !== undefined
              ? Option.getOrUndefined(Option.map(yield* Threads.get(owner.threadId).pipe(withDb), (t) => t.projectId))
              : owner?.cardId !== null && owner?.cardId !== undefined
                ? yield* projectOfCard(owner.cardId).pipe(withDb)
                : undefined;
          const project = ownerProject !== undefined ? capOfProject(ownerProject, owner?.threadId ?? undefined) : capOfApp(owner?.accountId ?? null);
          return yield* judge(join(store.dir, row.value.fileName), [store.dir], project);
        }
        if (source.kind === "test-screenshot") {
          // Only a screenshot the card's newest kept report lists, and only from the kept copies.
          const report = yield* CardRuns.latestTestReport(source.cardId).pipe(withDb);
          const listed = Option.isSome(report) && report.value.failures.some((f) => f.screenshot === source.path);
          const root = opts.testReportsDir === undefined ? null : realRoot(opts.testReportsDir);
          if (!listed || root === null) return yield* unavailable("outside-roots");
          const cardProject = yield* projectOfCard(source.cardId).pipe(withDb);
          return yield* judge(source.path, [root], cardProject === undefined ? null : capOfProject(cardProject));
        }
        const thread = yield* Threads.get(source.threadId).pipe(withDb);
        if (Option.isNone(thread)) {
          return yield* Effect.fail(new NotFound({ what: "thread", id: source.threadId }));
        }
        // The thread's own workdir: a card thread sees only its worktree (plus attachments),
        // and a root thread does not see `.aftermath/` (the card worktrees).
        const workdir = yield* workdirFor(thread.value.projectId, source.threadId).pipe(withDb);
        const threadExcluded = yield* excludedFor(source.threadId).pipe(withDb);
        const cwd = workdir.path;
        // Joined by hand, not `resolve`d: `..` is applied physically, after symlinks.
        const candidate = isAbsolute(source.path) ? source.path : `${cwd}${sep}${source.path}`;
        const projectRoot = realRoot(cwd);
        const roots = [projectRoot, store.dir].filter((root): root is string => root !== null);
        return yield* judge(
          candidate,
          roots,
          capOfProject(thread.value.projectId, source.threadId),
          { threadId: source.threadId, projectRoot },
          threadExcluded,
        );
      }).pipe(
        Effect.catchDefect(() =>
          log("media grant failed (database)").pipe(
            Effect.andThen(Effect.fail(new DbError({ message: DB_MESSAGE }))),
          ),
        ),
        Effect.tapError((error) =>
          logRefusal(error._tag === "MediaUnavailable" ? error.reason : error._tag),
        ),
      );

    return MediaGrants.of({ grant, lookup, size: () => byKey.size });
  }),
);
