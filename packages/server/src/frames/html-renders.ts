import { createHash, randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, isAbsolute, sep } from "node:path";
import {
  DbError,
  FRAME_PATH,
  HTML_BLOCK_FILE,
  HTML_BLOCK_MAX_BYTES,
  type HtmlRenderGrant,
  HtmlRenderUnavailable,
  type HtmlRenderUnavailableReason,
  isHtmlPath,
  MCP_APP_VIEW_FILE,
  type McpUiCsp,
  NotFound,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import * as Threads from "../db/threads.js";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import type { Confinement } from "../media/grants.js";
import { excludedFor, workdirFor } from "../workdir.js";

/*
 * HTML render grants (spec 2026-12-07 §3.3). A file grant binds one HTML file's real directory
 * (inside the thread's workdir, outside its excluded dirs): the route serves that file and its
 * siblings below the directory, never above. A block grant holds a code block's text in memory.
 * Caps are 256 random bits, kept by their hash, at most `MAX_RENDERS` (least recently used
 * dropped), and die with the server.
 */

const CAP_BYTES = 32;
export const MAX_RENDERS = 256;
/** What the screens of other Macs' designs may hold in memory, together. */
const SCREENS_MAX_BYTES = 128 * 1024 * 1024;
const DB_MESSAGE = "A database error occurred.";

export type RenderEntry =
  | {
      readonly kind: "file";
      /** The HTML file's real directory: the route's root for this cap. */
      readonly dir: string;
      /** The HTML file's name inside `dir`. */
      readonly entry: string;
      readonly confinement: Confinement;
      readonly projectId: string;
      /** An artifact's version: shown without the owner asking, so its frame reaches no network. */
      readonly closed?: true;
      /** A design's screens: each page gets `PICKER`, so the canvas can ask what is under the pointer. */
      readonly pick?: true;
    }
  /** `screen`: a design's from another Mac, served as an artifact is: no network, and the picker at its end. */
  | { readonly kind: "block"; readonly html: Buffer; readonly projectId: string; readonly screen?: true }
  /** MCP Apps (spec 2026-12-07): a tool's view, served with the CSP its server declared. */
  | { readonly kind: "mcp-app"; readonly html: Buffer; readonly csp: McpUiCsp; readonly projectId: string };

export interface HtmlRendersShape {
  readonly grantFile: (threadId: string, path: string) => Effect.Effect<HtmlRenderGrant, HtmlRenderUnavailable | NotFound | DbError>;
  readonly grantBlock: (threadId: string, html: string) => Effect.Effect<HtmlRenderGrant, HtmlRenderUnavailable | NotFound | DbError>;
  readonly lookup: (cap: string) => Option.Option<RenderEntry>;
  /** A cap for an MCP App view's HTML (the caller checked the thread); its URL. */
  readonly grantApp: (projectId: string, html: string, csp: McpUiCsp) => string;
  /** A cap for an artifact version's own folder (the caller checked it; a real path); its URL. */
  readonly grantArtifact: (projectId: string, dir: string, entry: string, pick?: boolean) => string;
  /** A cap for one screen of a design another Mac holds; its URL. */
  readonly grantScreen: (hostId: string, html: Buffer) => string;
}

export class HtmlRenders extends Context.Service<HtmlRenders, HtmlRendersShape>()("aftermath/HtmlRenders") {}

const keyOf = (cap: string): string => createHash("sha256").update(cap).digest("hex");
const unavailable = (reason: HtmlRenderUnavailableReason) => Effect.fail(new HtmlRenderUnavailable({ reason }));

/** The render URL of a cap: `FRAME_PATH/<cap>/<file>` (the file name percent-encoded). */
export const frameUrl = (cap: string, file: string): string => `${FRAME_PATH}/${cap}/${encodeURIComponent(file)}`;

/** An in-memory cap store (LRU by insertion order). Exported for the route's tests. */
export const makeRenderStore = (max = MAX_RENDERS) => {
  const byKey = new Map<string, RenderEntry>();
  return {
    put: (entry: RenderEntry): string => {
      const cap = randomBytes(CAP_BYTES).toString("base64url");
      byKey.set(keyOf(cap), entry);
      while (byKey.size > max) {
        const oldest = byKey.keys().next();
        if (oldest.done === true) break;
        byKey.delete(oldest.value);
      }
      return cap;
    },
    lookup: (cap: string): Option.Option<RenderEntry> => {
      const key = keyOf(cap);
      const entry = byKey.get(key);
      if (entry === undefined) return Option.none();
      byKey.delete(key);
      byKey.set(key, entry);
      return Option.some(entry);
    },
    drop: (cap: string): void => void byKey.delete(keyOf(cap)),
    size: () => byKey.size,
  };
};

const realRoot = (path: string): string | null => {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
};

export const htmlRendersLayer = Layer.effect(
  HtmlRenders,
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const store = makeRenderStore();

    const threadProject = (threadId: string) =>
      Effect.gen(function* () {
        const thread = yield* Threads.get(threadId).pipe(withDb);
        if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
        return thread.value.projectId;
      });

    const dbBoundary = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(Effect.catchDefect(() => Effect.fail(new DbError({ message: DB_MESSAGE }))));

    const grantFile: HtmlRendersShape["grantFile"] = (threadId, path) =>
      dbBoundary(
        Effect.gen(function* () {
          const projectId = yield* threadProject(threadId);
          if (!isHtmlPath(path)) return yield* unavailable("not-html");
          // The thread's own workdir: a card thread sees only its worktree, a root thread not `.aftermath/`.
          const workdir = yield* workdirFor(projectId, threadId).pipe(withDb);
          const excluded = yield* excludedFor(threadId).pipe(withDb);
          const root = realRoot(workdir.path);
          if (root === null) return yield* unavailable("not-found");
          // Joined by hand, not `resolve`d: `..` is applied physically, after symlinks.
          const candidate = isAbsolute(path) ? path : `${workdir.path}${sep}${path}`;
          let real: string;
          try {
            real = physicalPath(candidate);
          } catch {
            return yield* unavailable("outside-roots");
          }
          if (!isInsideDir(root, real) || excluded.some((dir) => isInsideExcluded(dir, real))) {
            return yield* unavailable("outside-roots");
          }
          if (!isHtmlPath(real)) return yield* unavailable("not-html");
          const isFile = yield* Effect.promise(() =>
            lstat(real).then(
              (s) => s.isFile(),
              () => false,
            ),
          );
          if (!isFile) return yield* unavailable("not-found");
          const entry = basename(real);
          const cap = store.put({ kind: "file", dir: dirname(real), entry, confinement: { roots: [root], excluded }, projectId });
          return { url: frameUrl(cap, entry) };
        }),
      );

    const grantBlock: HtmlRendersShape["grantBlock"] = (threadId, html) =>
      dbBoundary(
        Effect.gen(function* () {
          const projectId = yield* threadProject(threadId);
          const bytes = Buffer.from(html, "utf8");
          if (bytes.byteLength > HTML_BLOCK_MAX_BYTES) return yield* unavailable("too-large");
          const cap = store.put({ kind: "block", html: bytes, projectId });
          return { url: frameUrl(cap, HTML_BLOCK_FILE) };
        }),
      );

    const grantApp: HtmlRendersShape["grantApp"] = (projectId, html, csp) =>
      frameUrl(store.put({ kind: "mcp-app", html: Buffer.from(html, "utf8"), csp, projectId }), MCP_APP_VIEW_FILE);

    const grantArtifact: HtmlRendersShape["grantArtifact"] = (projectId, dir, entry, pick = false) =>
      frameUrl(store.put({ kind: "file", dir, entry, confinement: { roots: [dir], excluded: [] }, projectId, closed: true, ...(pick ? { pick: true as const } : {}) }), entry);

    /** Bytes held for hosts' designs: the oldest go first, so none can fill this Mac's memory. */
    const held = new Map<string, number>();
    const grantScreen: HtmlRendersShape["grantScreen"] = (hostId, html) => {
      const cap = store.put({ kind: "block", html, projectId: hostId, screen: true });
      held.set(cap, html.byteLength);
      let bytes = [...held.values()].reduce((a, b) => a + b, 0);
      for (const [old, size] of held) {
        if (bytes <= SCREENS_MAX_BYTES || old === cap) break;
        store.drop(old);
        held.delete(old);
        bytes -= size;
      }
      return frameUrl(cap, HTML_BLOCK_FILE);
    };

    return HtmlRenders.of({ grantFile, grantBlock, grantApp, grantArtifact, grantScreen, lookup: store.lookup });
  }),
);
