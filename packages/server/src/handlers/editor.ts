import { spawn } from "node:child_process";
import { lstat, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  EDITOR_MAX_WATCHED,
  EditorRefused,
  EditorRpcs,
  type EditorGitMark,
  type EditorTarget,
  type EditorTargetInfo,
  NotFound,
} from "@aftermath/contracts";
import { Effect, Fiber, Option, Queue, Stream } from "effect";
import { SqlClient } from "effect/sql";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { createEntry, deleteEntry, filterListed, listDir, readEditorBytes, readEditorFile, refused, renameEntry, walkFiles, writeEditorFile } from "../editor/files.js";
import { type Checkout, resolveIn } from "../editor/paths.js";
import { editedBy, linkedCards } from "../editor/doc-info.js";
import { infoOf, inspectChatPath, knownCommands, openArgsFor, type PathScopeDirs, unchangedSince } from "../editor/chat-paths.js";
import { findRipgrep, searchByScan, searchWithRipgrep, checkQuery } from "../editor/search.js";
import { watchFiles } from "../editor/watch.js";
import { gitBaseEnv } from "../git/env.js";
import { projectGitDir, workdirGitCheck } from "../git/project-git-dir.js";
import { runRemoteGit } from "../git/remote.js";
import * as Scm from "../git/scm/scm-service.js";
import { KanbanEngine, type KanbanEngineShape } from "../kanban/engine.js";
import { dbBoundary, dbBoundaryStream } from "./chat.js";
import { AGENT_RUNNING, reviewAgainAfterOwnerEdit } from "./scm.js";
import type { ThreadMoveShape } from "../thread-move/service.js";
import { workdirFor } from "../workdir.js";

/*
 * The side panel's Editor (2026-12-10): files of one checkout (the project root or an active
 * worktree of it), owner-only by `REMOTE_ACCESS`. Paths are resolved and checked on every call
 * (`editor/paths.ts`). A write into a card's worktree is refused while that card's agent or test
 * suite runs (the git panel's rule, checked again under the engine's `withGit` lock); once the
 * owner's saves there stop for `REVIEW_QUIET_MS`, the card is reviewed again, as after a git
 * panel commit. The approval gate is not involved: the
 * owner's own edits are not an agent's writes.
 */

/** What the editor needs of the engine. */
export type EditorEngine = Pick<KanbanEngineShape, "withGit" | "liveRunOf" | "suiteRunningOf" | "changed" | "resume" | "move">;

export interface EditorOptions {
  /** TEST ONLY: Reveal / Open externally record here instead of starting `open`. */
  readonly onOpen?: (args: ReadonlyArray<string>) => void;
  /** TEST ONLY: search without ripgrep (the scan fallback). */
  readonly noRipgrep?: boolean;
  /** How long after the last owner save in a card worktree its review runs again (ms). */
  readonly reviewQuietMs?: number;
  /** A thread's files on the machine it works on (`ThreadMoveShape.watchThere`); null: it works here. */
  readonly watchThere?: ThreadMoveShape["watchThere"];
}

/**
 * An owner's saves come in bursts: the card's review runs again once they stop for this long, not
 * after each one (a review run is the card's agent running, which would refuse the next save).
 */
export const REVIEW_QUIET_MS = 30_000;

interface Place {
  readonly projectId: string;
  readonly checkout: Checkout;
  readonly cardId: string | null;
  /** Whether git may be asked about this checkout (a repository in a shape the app trusts). */
  readonly git: boolean;
}

const PROJECT_LABEL = "Project root";
const LS_FILES_MAX_BUFFER = 64 * 1024 * 1024;

const isDir = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      (s) => s.isDirectory(),
      () => false,
    ),
  );
const present = (path: string) =>
  Effect.promise(() =>
    lstat(path).then(
      () => true,
      () => false,
    ),
  );

const attempt = <A>(what: string, run: () => Promise<A>): Effect.Effect<A, EditorRefused> =>
  Effect.tryPromise({ try: run, catch: (e) => (e instanceof EditorRefused ? e : refused("io", `${what} failed`)) });

const markOf = (e: { readonly x: string; readonly y: string; readonly kind: string }): EditorGitMark => {
  if (e.kind === "untracked") return "untracked";
  if (e.kind === "unmerged") return "conflicted";
  if (e.kind === "renamed") return "renamed";
  if (e.x === "A") return "added";
  if (e.x === "D" || e.y === "D") return "deleted";
  return "modified";
};

const openOnHost = (args: ReadonlyArray<string>) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn("/usr/bin/open", [...args], { stdio: "ignore", detached: true });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`open exited ${code}`))));
  });

export const makeEditorHandlers = (opts: EditorOptions = {}) =>
  EditorRpcs.toLayer(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const engine = yield* KanbanEngine;
      return buildEditorHandlers(sql, engine, opts);
    }),
  );

export const buildEditorHandlers = (sql: SqlClient.SqlClient, engine: EditorEngine, opts: EditorOptions = {}) => {
  const withSql = Effect.provideService(SqlClient.SqlClient, sql);

  /** Per card, the pending re-review (interrupted and restarted by each later save). */
  const pendingReviews = new Map<string, Fiber.Fiber<void, never>>();
  const quietMs = opts.reviewQuietMs ?? REVIEW_QUIET_MS;
  const reviewLater = (cardId: string) =>
    Effect.gen(function* () {
      const before = pendingReviews.get(cardId);
      if (before !== undefined) yield* Fiber.interrupt(before);
      // Forked from the request's fiber: the owner's actor travels with it.
      const fiber = yield* Effect.forkDetach(
        Effect.sleep(quietMs).pipe(
          Effect.andThen(Effect.suspend(() => (running(cardId) ? Effect.void : reviewAgainAfterOwnerEdit(engine, cardId).pipe(withSql)))),
          Effect.catchCause(() => Effect.logWarning("editor: review after an owner edit failed")),
          Effect.ensuring(Effect.sync(() => {
            if (pendingReviews.get(cardId) === fiber) pendingReviews.delete(cardId);
          })),
        ),
      );
      pendingReviews.set(cardId, fiber);
    });

  const running = (cardId: string | null): boolean =>
    cardId !== null && (engine.liveRunOf(cardId) !== undefined || engine.suiteRunningOf(cardId));

  const place = (projectId: string, target: EditorTarget): Effect.Effect<Place, EditorRefused | NotFound> =>
    Effect.gen(function* () {
      if (target.kind === "thread") {
        const thread = yield* Threads.get(target.threadId).pipe(withSql);
        if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: target.threadId }));
        const own = yield* Worktrees.byThread(target.threadId).pipe(withSql);
        return yield* place(thread.value.projectId, Option.isSome(own) ? { kind: "worktree", worktreeId: own.value.id } : { kind: "project" });
      }
      const project = yield* Projects.get(projectId).pipe(withSql);
      if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
      let path: string;
      let cardId: string | null = null;
      let git: boolean;
      if (target.kind === "project") {
        path = project.value.path;
        if (!(yield* isDir(path))) return yield* Effect.fail(refused("missing", "The project folder is gone"));
        git = (yield* present(join(path, ".git"))) && projectGitDir(path).ok;
      } else {
        const row = yield* Worktrees.get(target.worktreeId).pipe(withSql);
        if (Option.isNone(row) || row.value.projectId !== projectId) {
          return yield* Effect.fail(new NotFound({ what: "worktree", id: target.worktreeId }));
        }
        if (row.value.state !== "active") return yield* Effect.fail(refused("missing", "This worktree was removed"));
        path = row.value.path;
        cardId = row.value.cardId;
        if (!(yield* isDir(path))) return yield* Effect.fail(refused("missing", "The worktree folder is gone"));
        git = workdirGitCheck(path).ok;
      }
      const root = yield* Effect.promise(() => realpath(path).catch(() => path));
      return { projectId, checkout: { root, excludeAftermath: target.kind === "project" }, cardId, git };
    });

  /** A write: refused while the card's agent runs, checked again under the git lock; then the card is reviewed again. */
  const write = <A>(projectId: string, target: EditorTarget, what: string, run: (co: Checkout) => Promise<A>) =>
    Effect.gen(function* () {
      const p = yield* place(projectId, target);
      if (running(p.cardId)) return yield* Effect.fail(refused("agent-running", AGENT_RUNNING));
      const result = yield* engine.withGit(
        p.projectId,
        Effect.suspend(() => (running(p.cardId) ? Effect.fail(refused("agent-running", AGENT_RUNNING)) : attempt(what, () => run(p.checkout)))),
      );
      if (p.cardId !== null) {
        const cardId = p.cardId;
        yield* engine.changed(p.projectId).pipe(
          Effect.andThen(reviewLater(cardId)),
          Effect.catchCause(() => Effect.logWarning("editor: refresh after a write failed")),
        );
      }
      return result;
    });

  const ignoredBy = (p: Place) => (paths: ReadonlyArray<string>) =>
    !p.git
      ? Promise.resolve(new Set<string>())
      : Effect.runPromise(
          runRemoteGit(p.checkout.root, ["check-ignore", "-z", "--stdin"], gitBaseEnv(), {
            mode: "local",
            readOnly: true,
            stdin: `${paths.join("\0")}\0`,
            acceptExit: [1],
          }).pipe(
            Effect.map((out) => new Set(out.split("\0").filter((s) => s !== ""))),
            Effect.catch(() => Effect.succeed(new Set<string>())),
          ),
        );

  const listFiles = (p: Place) =>
    p.git
      ? runRemoteGit(p.checkout.root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], gitBaseEnv(), {
          mode: "local",
          readOnly: true,
          maxBuffer: LS_FILES_MAX_BUFFER,
        }).pipe(
          Effect.map((out) => filterListed(out.split("\0"))),
          Effect.catch(() => attempt("Listing files", () => walkFiles(p.checkout))),
        )
      : attempt("Listing files", () => walkFiles(p.checkout));

  const openExternally = (projectId: string, target: EditorTarget, path: string, reveal: boolean) =>
    Effect.gen(function* () {
      const p = yield* place(projectId, target);
      // "" shows the checkout's own folder (the project menu's Show in Finder); it is never opened.
      const r = resolveIn(p.checkout, path, { allowRoot: reveal });
      if (!r.ok) return yield* Effect.fail(refused("bad-path", r.why));
      const args = reveal ? ["-R", r.abs] : [r.abs];
      if (opts.onOpen !== undefined) return opts.onOpen(args);
      yield* attempt(reveal ? "Revealing in Finder" : "Opening", () => openOnHost(args));
    });

  /** A chat path's folders: the thread's checkout (its worktree, else the project root), or the project root. */
  const scopeDirs = (projectId: string | null, threadId: string | null): Effect.Effect<PathScopeDirs, NotFound> =>
    Effect.gen(function* () {
      let project = projectId;
      if (threadId !== null) {
        const thread = yield* Threads.get(threadId).pipe(withSql);
        if (Option.isNone(thread)) return yield* Effect.fail(new NotFound({ what: "thread", id: threadId }));
        project = thread.value.projectId;
      }
      if (project === null) return yield* Effect.fail(new NotFound({ what: "project", id: "" }));
      const workdir = yield* workdirFor(project, threadId ?? undefined).pipe(withSql);
      const root = yield* Effect.promise(() => realpath(workdir.path).catch(() => null));
      return { cwd: workdir.path, checkout: root === null ? null : { root, excludeAftermath: workdir.kind === "root" } };
    });

  return EditorRpcs.of({
    EditorTargets: ({ projectId, threadId }) =>
      Effect.gen(function* () {
        const project = yield* Projects.get(projectId).pipe(withSql);
        if (Option.isNone(project)) return yield* Effect.fail(new NotFound({ what: "project", id: projectId }));
        const rows = (yield* Worktrees.listByProject(projectId).pipe(withSql)).filter((w) => w.state === "active");
        const targets: EditorTargetInfo[] = [{ target: { kind: "project" }, label: PROJECT_LABEL, branch: null, cardId: null, running: false }];
        for (const w of rows) {
          let label = w.branch;
          if (w.cardId !== null) {
            const card = yield* Cards.get(w.cardId).pipe(withSql);
            if (Option.isSome(card)) label = card.value.title;
          } else if (w.threadId !== null) {
            const thread = yield* Threads.get(w.threadId).pipe(withSql);
            if (Option.isSome(thread)) label = thread.value.title;
          }
          targets.push({ target: { kind: "worktree", worktreeId: w.id }, label, branch: w.branch, cardId: w.cardId, running: running(w.cardId) });
        }
        let current: EditorTarget = { kind: "project" };
        if (threadId !== undefined) {
          const own = yield* Worktrees.byThread(threadId).pipe(withSql);
          if (Option.isSome(own) && own.value.projectId === projectId && own.value.state === "active") {
            current = { kind: "worktree", worktreeId: own.value.id };
          }
        }
        return { current, targets };
      }).pipe(dbBoundary("EditorTargets")),

    EditorListDir: ({ projectId, target, path }) =>
      place(projectId, target).pipe(
        Effect.flatMap((p) => attempt("Listing the folder", () => listDir(p.checkout, path, ignoredBy(p)))),
        dbBoundary("EditorListDir"),
      ),

    EditorGitStatus: ({ projectId, target }) =>
      Effect.gen(function* () {
        const p = yield* place(projectId, target);
        if (!p.git) return { git: false, entries: [] };
        const status = yield* Scm.readStatus({ projectId: p.projectId, dir: p.checkout.root, isProject: p.checkout.excludeAftermath === true }).pipe(Effect.option);
        if (Option.isNone(status)) return { git: false, entries: [] };
        return { git: true, entries: status.value.entries.map((e) => ({ path: e.path, mark: markOf(e) })) };
      }).pipe(dbBoundary("EditorGitStatus")),

    EditorListFiles: ({ projectId, target }) =>
      place(projectId, target).pipe(Effect.flatMap(listFiles), dbBoundary("EditorListFiles")),

    EditorReadFile: ({ projectId, target, path }) =>
      place(projectId, target).pipe(
        Effect.flatMap((p) => attempt("Opening the file", () => readEditorFile(p.checkout, path))),
        dbBoundary("EditorReadFile"),
      ),

    EditorReadBytes: ({ projectId, target, path }) =>
      place(projectId, target).pipe(
        Effect.flatMap((p) => attempt("Opening the file", () => readEditorBytes(p.checkout, path))),
        Effect.map((bytes) => ({ bytes })),
        dbBoundary("EditorReadBytes"),
      ),

    EditorDocInfo: ({ projectId, target, path }) =>
      Effect.gen(function* () {
        const p = yield* place(projectId, target);
        const r = resolveIn(p.checkout, path);
        if (!r.ok) return yield* Effect.fail(refused("bad-path", r.why));
        const by = yield* editedBy(p.checkout.root, r.rel, r.abs, p.git);
        const cards = yield* linkedCards(p.projectId, r.rel).pipe(withSql);
        return { editedBy: by, linkedCards: cards };
      }).pipe(dbBoundary("EditorDocInfo")),

    EditorWriteFile: ({ projectId, target, path, content, ifMatch }) =>
      write(projectId, target, "Saving", (co) => writeEditorFile(co, path, content, ifMatch)).pipe(
        Effect.map((etag) => ({ etag })),
        dbBoundary("EditorWriteFile"),
      ),

    EditorCreate: ({ projectId, target, path, kind }) =>
      write(projectId, target, "Creating", (co) => createEntry(co, path, kind)).pipe(dbBoundary("EditorCreate")),

    EditorRename: ({ projectId, target, from, to }) =>
      write(projectId, target, "Renaming", (co) => renameEntry(co, from, to)).pipe(dbBoundary("EditorRename")),

    EditorDelete: ({ projectId, target, path }) =>
      write(projectId, target, "Moving to the Trash", (co) => deleteEntry(co, path)).pipe(dbBoundary("EditorDelete")),

    EditorReveal: ({ projectId, target, path }) => openExternally(projectId, target, path, true).pipe(dbBoundary("EditorReveal")),

    EditorOpenExternal: ({ projectId, target, path }) =>
      openExternally(projectId, target, path, false).pipe(dbBoundary("EditorOpenExternal")),

    EditorInspectPaths: ({ projectId, threadId, paths }) =>
      Effect.gen(function* () {
        const dirs = yield* scopeDirs(projectId, threadId);
        return yield* Effect.promise(() => Promise.all(paths.map(async (path) => infoOf(path, await inspectChatPath(path, dirs)))));
      }).pipe(dbBoundary("EditorInspectPaths")),

    // Checked again on the click: the path may have changed since it was inspected.
    EditorOpenPath: ({ projectId, threadId, path, how }) =>
      Effect.gen(function* () {
        const dirs = yield* scopeDirs(projectId, threadId);
        const facts = yield* Effect.promise(() => inspectChatPath(path, dirs));
        if (facts === null) return yield* Effect.fail(refused("not-found", "Nothing is there any more"));
        const args = openArgsFor(facts, how);
        if (args === null) return yield* Effect.fail(refused("bad-path", "Apps, scripts and installers are shown in Finder, never opened"));
        // Right before `open`: still the very file inspected (not swapped for an app since).
        if (how === "open" && !(yield* Effect.promise(() => unchangedSince(facts)))) {
          return yield* Effect.fail(refused("not-found", "It changed while being opened; try again"));
        }
        if (opts.onOpen !== undefined) return opts.onOpen(args);
        yield* attempt(how === "reveal" ? "Revealing in Finder" : "Opening", () => openOnHost(args));
      }).pipe(dbBoundary("EditorOpenPath")),

    EditorKnownCommands: ({ names }) => Effect.promise(() => knownCommands(names)).pipe(dbBoundary("EditorKnownCommands")),

    EditorSearch: ({ projectId, target, query, regex, caseSensitive }) =>
      Effect.gen(function* () {
        const q = { query, regex, caseSensitive };
        yield* Effect.try({ try: () => checkQuery(q), catch: (e) => (e instanceof EditorRefused ? e : refused("bad-query", "Search failed")) });
        const p = yield* place(projectId, target);
        const rg = opts.noRipgrep === true ? null : findRipgrep();
        if (rg !== null) return yield* attempt("Search", () => searchWithRipgrep(p.checkout, q, rg));
        const files = yield* listFiles(p);
        return yield* attempt("Search", () => searchByScan(p.checkout, q, files.paths));
      }).pipe(dbBoundary("EditorSearch")),

    EditorWatch: ({ projectId, target, paths }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const there = yield* opts.watchThere?.({ projectId, target, paths }) ?? Effect.succeed(null);
          if (there !== null) return there;
          const p = yield* place(projectId, target);
          const files = [...new Set(paths)].slice(0, EDITOR_MAX_WATCHED).flatMap((rel) => {
            const r = resolveIn(p.checkout, rel);
            return r.ok ? [{ rel, abs: r.abs }] : [];
          });
          return Stream.callback<{ path: string; etag: string | null }>((queue) =>
            Effect.acquireRelease(
              Effect.sync(() => watchFiles(files, (change) => Queue.offerUnsafe(queue, change))),
              (stop) => Effect.sync(stop),
            ),
          );
        }),
      ).pipe(dbBoundaryStream("EditorWatch")),
  });
};
