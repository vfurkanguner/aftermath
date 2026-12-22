import { realpathSync } from "node:fs";
import { relative, sep } from "node:path";
import {
  type AccountContext,
  type EventBody,
  NotFound,
  OUTSIDE_SESSION_LIVE_MS,
  OUTSIDE_SESSIONS_MAX,
  type OutsideSession,
  type OutsideSessionPreview,
  OutsideSessionRefused,
  OutsideSessionsUnavailable,
  type OutsideSource,
  type ThreadEvent,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, Semaphore } from "effect";
import { SqlClient } from "effect/sql";
import { AccountService } from "../accounts/account-service.js";
import { resolveAccountFor } from "../accounts/resolve.js";
import { ChatService } from "../chat/chat-service.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import type { ImportedTurn } from "../db/threads.js";
import { maskSecrets } from "../kanban/diff-gates.js";
import type { CodexHistoryTurn } from "@aftermath/agent-codex";
import { appServerCodexReader, type CodexHistoryReader, mapCodexHistory } from "./codex.js";
import { mapHistory } from "./history.js";
import { type ReaderAccount, type SessionInfo, type SessionMessage, type SessionReader, workerSessionReader } from "./worker.js";

/*
 * Agent import (spec 2026-12-06-agent-import-design.md §4): the "From terminal" list, its
 * read-only preview and "Continue in Aftermath". Transcripts are read only through the SDK's
 * session functions (`worker.ts`); `dir` is always the project's registered root, and session
 * ids are checked before they reach the reader.
 */

/** Session ids are UUIDs: anything else never reaches the reader (as `session-move.ts`). */
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The list is cached this long per project (an import drops it). */
export const LIST_CACHE_MS = 10_000;
/** The preview reads at most this many messages. */
export const PREVIEW_MESSAGES_MAX = 400;
/** An import keeps at most this many of the newest messages. */
export const IMPORT_MESSAGES_MAX = 5_000;
/** Where card and worktree-chat worktrees live under a project root: their sessions are Aftermath's. */
const AFTERMATH_WORKTREES = `${sep}.aftermath${sep}worktrees${sep}`;
/** The synthetic thread id of preview events. */
export const PREVIEW_THREAD_ID = "preview";
/** The `turn-started` model of imported turns: the session chose its own. */
const IMPORTED_MODEL = "default";

export const FORKED_NOTICE = "This session was still active in the terminal, so Aftermath continues a copy of it.";
export const TRUNCATED_NOTICE = "Older messages of this session were left out of the imported history.";

/** A path as it really is (symlinks, `/tmp` → `/private/tmp`); as given when it is gone. */
const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * Where the session ran, relative to the project root, when that is not the root itself (another
 * git worktree the SDK lists with `includeWorktrees`); null for the root, or when the transcript
 * names no cwd (the SDK found it under the root's own folder).
 */
export const elsewhereOf = (root: string, cwd: string | undefined): string | null => {
  if (cwd === undefined || cwd === "") return null;
  const rel = relative(realOr(root), realOr(cwd));
  return rel === "" ? null : rel;
};

export interface OutsideSessionsShape {
  readonly list: (projectId: string, fresh?: boolean) => Effect.Effect<ReadonlyArray<OutsideSession>, NotFound | OutsideSessionsUnavailable>;
  readonly preview: (
    projectId: string,
    accountId: string,
    sessionId: string,
    source?: OutsideSource,
  ) => Effect.Effect<OutsideSessionPreview, NotFound | OutsideSessionRefused | OutsideSessionsUnavailable>;
  readonly importSession: (
    projectId: string,
    accountId: string,
    sessionId: string,
    source?: OutsideSource,
  ) => Effect.Effect<{ readonly threadId: string; readonly forked: boolean }, NotFound | OutsideSessionRefused | OutsideSessionsUnavailable>;
}

/** One outside session as the session-search indexer sees it. */
export interface IndexableSession {
  readonly sessionId: string;
  readonly accountId: string;
  readonly title: string;
  readonly lastModified: number;
}

export interface OutsideSessionsIndexShape {
  /**
   * Every outside session of the project over every live Claude account (no cap, no cache), the
   * same ones `list` shows: unsafe ids, sessions a chat holds and Aftermath's own worktrees left out.
   */
  readonly indexList: (projectId: string) => Effect.Effect<ReadonlyArray<IndexableSession>, NotFound | OutsideSessionsUnavailable>;
  /** The newest `max` messages of one session (read in the worker, through the SDK). */
  readonly indexMessages: (
    projectId: string,
    accountId: string,
    sessionId: string,
    max: number,
  ) => Effect.Effect<ReadonlyArray<SessionMessage>, NotFound | OutsideSessionsUnavailable>;
  /**
   * The project's Codex threads over every Codex account, through Codex's own `thread/list`: those
   * that ran in the project's root or a folder under it, Aftermath's own worktrees and threads a
   * chat holds left out. Fails when no Codex account could be listed (Codex missing).
   */
  readonly codexIndexList: (projectId: string) => Effect.Effect<ReadonlyArray<IndexableSession>, NotFound | OutsideSessionsUnavailable>;
  /** One Codex thread's text turns (`thread/read`). */
  readonly codexIndexTurns: (
    projectId: string,
    accountId: string,
    threadId: string,
  ) => Effect.Effect<ReadonlyArray<CodexHistoryTurn>, NotFound | OutsideSessionsUnavailable>;
}

export class OutsideSessionsService extends Context.Service<OutsideSessionsService, OutsideSessionsShape & OutsideSessionsIndexShape>()(
  "aftermath/OutsideSessionsService",
) {}

export interface OutsideSessionsOptions {
  readonly reader?: SessionReader;
  /** Codex's history through its app-server; tests pass their own. */
  readonly codex?: CodexHistoryReader;
  readonly now?: () => number;
}

/** Logs by the error's name only: a reader message may name a path. */
const logFailure = (what: string, cause: unknown): void => {
  const name = cause instanceof Error ? cause.name : typeof cause;
  console.error(`[server] outside sessions: ${what} failed (${name})`);
};

const unavailable = () => new OutsideSessionsUnavailable({ message: "Claude Code's sessions could not be read." });

/** The session's title as shown: its custom title, else summary, else first prompt; masked. */
export const sessionTitle = (info: SessionInfo): string => {
  const raw = [info.customTitle, info.summary, info.firstPrompt].find((t) => typeof t === "string" && t.trim() !== "") ?? "";
  return maskSecrets(raw.replace(/\s+/g, " ").trim()).text.slice(0, 200);
};

/** A session in a card or worktree chat's worktree is Aftermath's own. */
const underAftermathWorktree = (root: string, cwd: string | undefined): boolean =>
  cwd !== undefined && (cwd + sep).startsWith(root + AFTERMATH_WORKTREES);

export const makeOutsideSessions = (opts: OutsideSessionsOptions = {}) =>
  Effect.gen(function* () {
    const db = yield* Effect.context<SqlClient.SqlClient>();
    const withDb = Effect.provideContext(db);
    const chat = yield* ChatService;
    const accounts = yield* AccountService;
    const reader = opts.reader ?? workerSessionReader();
    const codexReader = opts.codex ?? appServerCodexReader();
    const now = opts.now ?? Date.now;
    const cache = new Map<string, { readonly at: number; readonly value: ReadonlyArray<OutsideSession> }>();

    const projectRoot = (projectId: string) =>
      Effect.flatMap(Projects.get(projectId).pipe(withDb), (p) =>
        Option.isNone(p) ? Effect.fail(new NotFound({ what: "project", id: projectId })) : Effect.succeed(p.value.path),
      );

    /**
     * A Claude account a chat may be made on (the rule `createThread` applies: it exists, is of the
     * claude kind and is not removed), with what its reader needs; NotFound otherwise. Checked
     * before anything is read or forked, so a refused account never leaves an orphan fork.
     */
    const accountReader = (accountId: string) =>
      resolveAccountFor(accounts, "claude", accountId).pipe(
        Effect.flatMap((id) => accounts.contextFor(id)),
        Effect.map((ctx): ReaderAccount => ({ configDir: ctx.configDir })),
        Effect.catchTags({
          AccountNotFound: () => Effect.fail(new NotFound({ what: "account", id: accountId })),
          AccountInvalid: () => Effect.fail(new NotFound({ what: "account", id: accountId })),
        }),
      );

    /** The Claude accounts sessions are listed for: only those `accountReader` accepts. */
    const claudeAccounts = Effect.flatMap(accounts.list(), (all) =>
      Effect.forEach(all.filter((a) => a.kind === "claude"), (a) =>
        accountReader(a.id).pipe(
          Effect.map((reader) => [{ id: a.id, reader }]),
          Effect.orElseSucceed(() => []),
        ),
      ).pipe(Effect.map((rows) => rows.flat())),
    );

    /**
     * Two writers on one transcript is the hazard: a session a chat already holds is never taken
     * again. The chat is handed back only when it is in this project on this account.
     */
    const takenBy = (projectId: string, accountId: string, sessionId: string) =>
      Effect.flatMap(Threads.sessionHolder(sessionId).pipe(withDb), (holder) =>
        Effect.succeed(
          holder === null
            ? null
            : { threadId: holder.projectId === projectId && holder.accountId === accountId ? holder.id : null },
        ),
      );
    const refusedTaken = (threadId: string | null) => new OutsideSessionRefused({ reason: "taken", where: null, threadId });

    const read = <A>(what: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => (logFailure(what, cause), unavailable()) });

    const isLive = (info: SessionInfo): boolean => now() - info.lastModified < OUTSIDE_SESSION_LIVE_MS;

    const list: OutsideSessionsShape["list"] = (projectId, fresh = false) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        const hit = fresh ? undefined : cache.get(projectId);
        if (hit !== undefined && now() - hit.at < LIST_CACHE_MS) return hit.value;
        const all = yield* claudeAccounts;
        const results = yield* Effect.forEach(
          all,
          (a) =>
            Effect.promise(() =>
              reader.list(a.reader, root).then(
                (infos) => ({ ok: true as const, accountId: a.id, infos }),
                (cause: unknown) => (logFailure("list", cause), { ok: false as const }),
              ),
            ),
          { concurrency: 4 },
        );
        if (all.length > 0 && results.every((r) => !r.ok)) return yield* Effect.fail(unavailable());
        const linked = yield* Threads.linkedSessionIds().pipe(withDb);
        const byId = new Map<string, OutsideSession>();
        for (const r of results) {
          if (!r.ok) continue;
          for (const info of r.infos) {
            if (!SAFE_SESSION_ID.test(info.sessionId) || linked.has(info.sessionId)) continue;
            if (underAftermathWorktree(root, info.cwd)) continue;
            const prev = byId.get(info.sessionId);
            if (prev !== undefined && prev.lastModified >= info.lastModified) continue;
            byId.set(info.sessionId, {
              sessionId: info.sessionId,
              accountId: r.accountId,
              title: sessionTitle(info) || "Terminal session",
              branch: typeof info.gitBranch === "string" && info.gitBranch !== "" ? info.gitBranch : null,
              lastModified: Math.max(0, Math.floor(info.lastModified)),
              live: isLive(info),
              elsewhere: elsewhereOf(root, info.cwd),
            });
          }
        }
        const value = [...byId.values()].sort((a, b) => b.lastModified - a.lastModified).slice(0, OUTSIDE_SESSIONS_MAX);
        cache.set(projectId, { at: now(), value });
        return value;
      });

    /** The session's info in this project, for this account; NotFound when it is not there. */
    const sessionIn = (root: string, account: ReaderAccount, sessionId: string) =>
      Effect.gen(function* () {
        if (!SAFE_SESSION_ID.test(sessionId)) return yield* Effect.fail(new NotFound({ what: "session", id: sessionId }));
        const info = yield* read("info", () => reader.info(account, root, sessionId));
        if (info === null || info.sessionId !== sessionId) return yield* Effect.fail(new NotFound({ what: "session", id: sessionId }));
        return info;
      });

    const preview: OutsideSessionsShape["preview"] = (projectId, accountId, sessionId, source) =>
      source === "codex" ? codexPreview(projectId, accountId, sessionId) : Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        const account = yield* accountReader(accountId);
        const taken = SAFE_SESSION_ID.test(sessionId) ? yield* takenBy(projectId, accountId, sessionId) : null;
        if (taken !== null) return yield* Effect.fail(refusedTaken(taken.threadId));
        const info = yield* sessionIn(root, account, sessionId);
        const messages = yield* read("messages", () => reader.messages(account, root, sessionId, PREVIEW_MESSAGES_MAX + 1));
        const truncated = messages.length > PREVIEW_MESSAGES_MAX;
        const at = new Date(info.lastModified).toISOString();
        const mapped = mapHistory(messages.slice(0, PREVIEW_MESSAGES_MAX), { model: IMPORTED_MODEL, fallbackAt: at });
        const events: ThreadEvent[] = [];
        let seq = 0;
        for (const turn of mapped.turns) {
          for (const body of turn.bodies) {
            seq += 1;
            events.push({ threadId: PREVIEW_THREAD_ID, seq, turnId: turn.turnId, at: turn.at, body });
          }
        }
        return { events, masked: mapped.masked, truncated, live: isLive(info) };
      });

    /** `notice` inside the last turn, before its end (a new turn when there is none). */
    const withNotice = (turns: ReadonlyArray<ImportedTurn>, text: string, at: string): ReadonlyArray<ImportedTurn> => {
      const notice: EventBody = { type: "notice", text };
      const last = turns.at(-1);
      if (last === undefined) return [{ turnId: "imported-notice", at, bodies: [notice, { type: "turn-completed" }] }];
      const bodies = [...last.bodies];
      const end = bodies.at(-1)?.type === "turn-completed" ? bodies.length - 1 : bodies.length;
      bodies.splice(end, 0, notice);
      return [...turns.slice(0, -1), { ...last, bodies }];
    };

    /**
     * One import per outside session at a time (two windows, or a retry after a slow answer): the
     * second waits, then finds the first one's chat. Without it both would pass the "already
     * imported" check across the reader's round-trips, and two chats would write one transcript
     * (or two forks would be made). The insert re-checks in its transaction and a unique index
     * backs it (0037). Locks are dropped once no import of that session waits.
     */
    const importLocks = new Map<string, { readonly lock: Semaphore.Semaphore; waiting: number }>();
    const oneAtATime = <A, E>(sessionId: string, effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      Effect.suspend(() => {
        let entry = importLocks.get(sessionId);
        if (entry === undefined) {
          entry = { lock: Semaphore.makeUnsafe(1), waiting: 0 };
          importLocks.set(sessionId, entry);
        }
        const held = entry;
        held.waiting += 1;
        return held.lock.withPermits(1)(effect).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              held.waiting -= 1;
              if (held.waiting === 0 && importLocks.get(sessionId) === held) importLocks.delete(sessionId);
            }),
          ),
        );
      });

    const importSession: OutsideSessionsShape["importSession"] = (projectId, accountId, sessionId, source) =>
      oneAtATime(sessionId, source === "codex" ? codexImportOnce(projectId, accountId, sessionId) : importOnce(projectId, accountId, sessionId));

    const importOnce = (projectId: string, accountId: string, sessionId: string) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        if (!SAFE_SESSION_ID.test(sessionId)) return yield* Effect.fail(new NotFound({ what: "session", id: sessionId }));
        // Held by a chat already (checked under the session's lock): that chat when it is this
        // project's on this account (idempotent), else refused. Never a second writer.
        const taken = yield* takenBy(projectId, accountId, sessionId);
        if (taken !== null) {
          if (taken.threadId !== null) return { threadId: taken.threadId, forked: false };
          return yield* Effect.fail(refusedTaken(null));
        }
        // The account first: nothing is read or forked for one a chat could not be made on.
        const account = yield* accountReader(accountId);
        // Live is decided now, not when the list was read.
        const info = yield* sessionIn(root, account, sessionId);
        // The chat runs in the project root, and the SDK resumes a session by its cwd: one that ran
        // in another worktree is never continued here (it would run in the wrong folder).
        const where = elsewhereOf(root, info.cwd);
        if (where !== null) return yield* Effect.fail(new OutsideSessionRefused({ reason: "elsewhere", where, threadId: null }));
        const live = isLive(info);
        // Only the newest messages cross back from the worker (a long session never comes whole).
        const tail = yield* read("tail", () => reader.tail(account, root, sessionId, IMPORT_MESSAGES_MAX));
        const fallbackAt = new Date(info.lastModified).toISOString();
        let turns = mapHistory(tail.messages, { model: IMPORTED_MODEL, fallbackAt }).turns;
        if (tail.messages.length < tail.total) {
          turns = [{ turnId: "imported-truncated", at: fallbackAt, bodies: [{ type: "notice", text: TRUNCATED_NOTICE }, { type: "turn-completed" }] }, ...turns];
        }
        // Two writers on one transcript is the hazard: a live session is forked, the copy resumed.
        const resumeId = live ? yield* read("fork", () => reader.fork(account, root, sessionId)) : sessionId;
        if (live) turns = withNotice(turns, FORKED_NOTICE, fallbackAt);
        const thread = yield* chat
          .importThread({ projectId, accountId, title: sessionTitle(info), sessionId: resumeId, originSessionId: sessionId, turns })
          .pipe(Effect.catchTags({ AccountInvalid: () => Effect.fail(new NotFound({ what: "account", id: accountId })), AccountNotFound: () => Effect.fail(new NotFound({ what: "account", id: accountId })) }));
        cache.delete(projectId);
        return { threadId: thread.id, forked: live };
      });

    const indexList: OutsideSessionsIndexShape["indexList"] = (projectId) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        const all = yield* claudeAccounts;
        const results = yield* Effect.forEach(
          all,
          (a) =>
            Effect.promise(() =>
              reader.list(a.reader, root).then(
                (infos) => ({ ok: true as const, accountId: a.id, infos }),
                (cause: unknown) => (logFailure("index list", cause), { ok: false as const }),
              ),
            ),
          { concurrency: 2 },
        );
        // Any account that could not be listed: the whole list is unknown (nothing is dropped).
        if (results.some((r) => !r.ok)) return yield* Effect.fail(unavailable());
        const linked = yield* Threads.linkedSessionIds().pipe(withDb);
        const byId = new Map<string, IndexableSession>();
        for (const r of results) {
          if (!r.ok) continue;
          for (const info of r.infos) {
            if (!SAFE_SESSION_ID.test(info.sessionId) || linked.has(info.sessionId)) continue;
            if (underAftermathWorktree(root, info.cwd)) continue;
            const prev = byId.get(info.sessionId);
            if (prev !== undefined && prev.lastModified >= info.lastModified) continue;
            byId.set(info.sessionId, {
              sessionId: info.sessionId,
              accountId: r.accountId,
              title: sessionTitle(info) || "Terminal session",
              lastModified: Math.max(0, Math.floor(info.lastModified)),
            });
          }
        }
        return [...byId.values()];
      });

    const indexMessages: OutsideSessionsIndexShape["indexMessages"] = (projectId, accountId, sessionId, max) =>
      Effect.gen(function* () {
        if (!SAFE_SESSION_ID.test(sessionId)) return yield* Effect.fail(new NotFound({ what: "session", id: sessionId }));
        const root = yield* projectRoot(projectId);
        const account = yield* accountReader(accountId);
        const tail = yield* read("index tail", () => reader.tail(account, root, sessionId, max));
        return tail.messages;
      });

    // ---- Codex (agent session search): Codex's own history, through its app-server.

    /** A Codex account a Codex chat may be made on, as the reader needs it; NotFound otherwise. */
    const codexAccount = (accountId: string) =>
      resolveAccountFor(accounts, "codex", accountId).pipe(
        Effect.flatMap((id) => accounts.contextFor(id)),
        Effect.catchTags({
          AccountNotFound: () => Effect.fail(new NotFound({ what: "account", id: accountId })),
          AccountInvalid: () => Effect.fail(new NotFound({ what: "account", id: accountId })),
        }),
      );
    const codexUnavailable = () => new OutsideSessionsUnavailable({ message: "Codex's sessions could not be read." });
    /**
     * Every Codex account, as the reader needs it. One that cannot be resolved right now (a re-login
     * under way) fails the whole list: its threads are unknown, and nothing is dropped on a guess.
     */
    const codexAccounts = Effect.flatMap(accounts.list(), (all) =>
      Effect.forEach(all.filter((a) => a.kind === "codex"), (a) =>
        codexAccount(a.id).pipe(
          Effect.map((ctx) => ({ id: a.id, ctx })),
          Effect.mapError(() => codexUnavailable()),
        ),
      ),
    );
    const readCodex = <A>(what: string, run: () => Promise<A>) =>
      Effect.tryPromise({ try: run, catch: (cause) => (logFailure(`codex ${what}`, cause), codexUnavailable()) });

    /** Where a Codex thread ran relative to the root: "" for the root itself, null when outside it. */
    const codexWhere = (root: string, cwd: string): string | null => {
      const rel = relative(realOr(root), realOr(cwd));
      if (rel === "") return "";
      return rel.startsWith("..") || rel.startsWith(sep) ? null : rel;
    };

    /** One account's threads of this project (listing shared by every project: cached by the reader). */
    const codexThreadsIn = (root: string, ctx: AccountContext) =>
      readCodex("list", () => codexReader.list(ctx)).pipe(
        Effect.map((threads) =>
          threads.filter((t) => SAFE_SESSION_ID.test(t.id) && codexWhere(root, t.cwd) !== null && !underAftermathWorktree(realOr(root), realOr(t.cwd))),
        ),
      );

    const codexIndexList: OutsideSessionsIndexShape["codexIndexList"] = (projectId) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        const all = yield* codexAccounts;
        if (all.length === 0) return [];
        const results = yield* Effect.forEach(all, (a) => Effect.exit(codexThreadsIn(root, a.ctx).pipe(Effect.map((threads) => ({ accountId: a.id, threads })))));
        // Any account that could not be listed: the whole list is unknown (nothing is dropped).
        const ok = results.flatMap((r) => (r._tag === "Success" ? [r.value] : []));
        if (ok.length < results.length) return yield* Effect.fail(codexUnavailable());
        const linked = yield* Threads.linkedSessionIds().pipe(withDb);
        // Nested projects (/repo and /repo/packages/app): a thread belongs to the deepest root it ran
        // under only, so two projects never take the same index row in turn on every refresh.
        const deeper = (yield* Projects.list().pipe(withDb))
          .map((p) => p.path)
          .filter((path) => path !== root && (codexWhere(root, path) ?? "") !== "");
        const byId = new Map<string, IndexableSession>();
        for (const { accountId, threads } of ok) {
          for (const t of threads) {
            if (linked.has(t.id)) continue;
            if (deeper.some((path) => codexWhere(path, t.cwd) !== null)) continue;
            const prev = byId.get(t.id);
            if (prev !== undefined && prev.lastModified >= t.updatedAtMs) continue;
            byId.set(t.id, { sessionId: t.id, accountId, title: maskSecrets(t.title).text.slice(0, 200) || "Codex session", lastModified: t.updatedAtMs });
          }
        }
        return [...byId.values()];
      });

    /** The thread as listed for this project and account; NotFound when it is not there. */
    const codexThread = (root: string, ctx: AccountContext, threadId: string) =>
      Effect.gen(function* () {
        if (!SAFE_SESSION_ID.test(threadId)) return yield* Effect.fail(new NotFound({ what: "session", id: threadId }));
        const threads = yield* codexThreadsIn(root, ctx);
        const thread = threads.find((t) => t.id === threadId);
        if (thread === undefined) return yield* Effect.fail(new NotFound({ what: "session", id: threadId }));
        return thread;
      });

    const codexIndexTurns: OutsideSessionsIndexShape["codexIndexTurns"] = (projectId, accountId, threadId) =>
      Effect.gen(function* () {
        if (!SAFE_SESSION_ID.test(threadId)) return yield* Effect.fail(new NotFound({ what: "session", id: threadId }));
        yield* projectRoot(projectId);
        const ctx = yield* codexAccount(accountId);
        return yield* readCodex("read", () => codexReader.read(ctx, threadId));
      });

    const codexPreview = (projectId: string, accountId: string, threadId: string) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        const ctx = yield* codexAccount(accountId);
        const taken = SAFE_SESSION_ID.test(threadId) ? yield* takenBy(projectId, accountId, threadId) : null;
        if (taken !== null) return yield* Effect.fail(refusedTaken(taken.threadId));
        const thread = yield* codexThread(root, ctx, threadId);
        const history = yield* readCodex("read", () => codexReader.read(ctx, threadId));
        const truncated = history.length > PREVIEW_MESSAGES_MAX;
        const mapped = mapCodexHistory(history.slice(0, PREVIEW_MESSAGES_MAX), { model: IMPORTED_MODEL, fallbackAt: new Date(thread.updatedAtMs).toISOString() });
        const events: ThreadEvent[] = [];
        let seq = 0;
        for (const turn of mapped.turns) {
          for (const body of turn.bodies) {
            seq += 1;
            events.push({ threadId: PREVIEW_THREAD_ID, seq, turnId: turn.turnId, at: turn.at, body });
          }
        }
        return { events, masked: mapped.masked, truncated, live: now() - thread.updatedAtMs < OUTSIDE_SESSION_LIVE_MS };
      });

    /**
     * A Codex thread becomes a Codex chat whose session is the thread itself: its next turn resumes
     * it with `thread/resume` (the adapter's own resume). A thread still being written is refused
     * (`live`): Codex would have two writers, and no copy is made of it.
     */
    const codexImportOnce = (projectId: string, accountId: string, threadId: string) =>
      Effect.gen(function* () {
        const root = yield* projectRoot(projectId);
        if (!SAFE_SESSION_ID.test(threadId)) return yield* Effect.fail(new NotFound({ what: "session", id: threadId }));
        const taken = yield* takenBy(projectId, accountId, threadId);
        if (taken !== null) {
          if (taken.threadId !== null) return { threadId: taken.threadId, forked: false };
          return yield* Effect.fail(refusedTaken(null));
        }
        const ctx = yield* codexAccount(accountId);
        const thread = yield* codexThread(root, ctx, threadId);
        const where = codexWhere(root, thread.cwd);
        if (where !== null && where !== "") return yield* Effect.fail(new OutsideSessionRefused({ reason: "elsewhere", where, threadId: null }));
        if (now() - thread.updatedAtMs < OUTSIDE_SESSION_LIVE_MS) {
          return yield* Effect.fail(new OutsideSessionRefused({ reason: "live", where: null, threadId: null }));
        }
        const history = yield* readCodex("read", () => codexReader.read(ctx, threadId));
        const fallbackAt = new Date(thread.updatedAtMs).toISOString();
        let turns = mapCodexHistory(history.slice(-IMPORT_MESSAGES_MAX), { model: IMPORTED_MODEL, fallbackAt }).turns;
        if (history.length > IMPORT_MESSAGES_MAX) {
          turns = [{ turnId: "imported-truncated", at: fallbackAt, bodies: [{ type: "notice", text: TRUNCATED_NOTICE }, { type: "turn-completed" }] }, ...turns];
        }
        const chatThread = yield* chat
          .importThread({ projectId, agent: "codex", accountId, title: thread.title, sessionId: threadId, originSessionId: threadId, turns })
          .pipe(Effect.catchTags({ AccountInvalid: () => Effect.fail(new NotFound({ what: "account", id: accountId })), AccountNotFound: () => Effect.fail(new NotFound({ what: "account", id: accountId })) }));
        return { threadId: chatThread.id, forked: false };
      });

    return { list, preview, importSession, indexList, indexMessages, codexIndexList, codexIndexTurns } satisfies OutsideSessionsShape & OutsideSessionsIndexShape;
  });

export const outsideSessionsLayer = (opts: OutsideSessionsOptions = {}) => Layer.effect(OutsideSessionsService, makeOutsideSessions(opts));
