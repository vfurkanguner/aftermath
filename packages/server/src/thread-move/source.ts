import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type MovePeer, type MoveRefusal, type ThreadBundleV1, ThreadMoveRefused } from "@aftermath/contracts";
import { Cause, Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import { findSessionFiles } from "../chat/session-bundle.js";
import * as CardActivity from "../db/card-activity.js";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Moves from "../db/thread-moves.js";
import * as Threads from "../db/threads.js";
import * as Worktrees from "../db/worktrees.js";
import { captureWorktree, MoveGitRefused, repoIdentity } from "../git/move.js";
import { removeWorktree } from "../git/worktree.js";
import { ensureStaging, partPath, removeStaging, sha256File, sizeOf, stagingDir } from "./staging.js";

/*
 * Thread move, the source's side (spec §Two phases): freeze the thread tree and build its bundle;
 * later commit (the thread becomes a read-only link, its card goes), abort (everything as before),
 * or, after the target's first resumed turn, remove the worktree (the branch stays).
 */

const MESSAGES_PAGE = 2_000;
const CARD_ACTIVITY_MAX = 1_000;
const CARD_RUNS_MAX = 500;

export interface SourceDeps {
  readonly sql: SqlClient.SqlClient;
  readonly chat: ChatServiceShape;
  readonly accounts: AccountServiceShape;
  readonly dataDir: string;
  /** This machine as the target sees it. */
  readonly me: () => MovePeer;
  /** The card's live run, if any (the board engine's view). */
  readonly cardBusy: (cardId: string) => boolean;
  readonly boardChanged: (projectId: string) => Effect.Effect<void>;
}

const refused = (reason: MoveRefusal) => new ThreadMoveRefused({ reason });

/** The thread tree a move takes: the root (a sub-chat moves with its root) and its sub-chats. */
const treeOf = (threadId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const thread = yield* Threads.get(threadId);
    if (Option.isNone(thread)) return Option.none();
    const rootId = thread.value.parentThreadId ?? thread.value.id;
    const root = rootId === thread.value.id ? thread.value : Option.getOrUndefined(yield* Threads.get(rootId));
    if (root === undefined) return Option.none();
    const children = yield* sql<{ id: string }>`SELECT id FROM threads WHERE parent_thread_id = ${rootId} ORDER BY created_at, rowid`;
    return Option.some({ root, childIds: children.map((c) => c.id) });
  }).pipe(Effect.orDie);

const accountRef = (accounts: AccountServiceShape, accountId: string) =>
  Effect.gen(function* () {
    const fallback = yield* accounts.defaultFor("claude");
    const account = yield* accounts.get(accountId).pipe(Effect.option);
    if (Option.isNone(account) || account.value.id === fallback.id) return { accountName: null, accountIsDefault: true, configDir: Option.isNone(account) ? fallback.configDir : account.value.configDir };
    return { accountName: account.value.name, accountIsDefault: false, configDir: account.value.configDir };
  });

/** Writes one thread's messages as JSON lines (page by page) into `path`; their count. */
const writeMessages = (threadId: string, path: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    let after = 0;
    let count = 0;
    let out = "";
    for (;;) {
      const rows = yield* sql<{ seq: number; turnId: string; type: string; body: string; at: string; actor: string | null }>`
        SELECT seq, turn_id AS turnId, type, body, at, actor FROM messages
        WHERE thread_id = ${threadId} AND seq > ${after} ORDER BY seq LIMIT ${MESSAGES_PAGE}`;
      for (const r of rows) out += `${JSON.stringify({ seq: r.seq, turnId: r.turnId, type: r.type, body: r.body, at: r.at, actor: r.actor })}\n`;
      count += rows.length;
      if (rows.length < MESSAGES_PAGE) break;
      after = rows[rows.length - 1]!.seq;
    }
    yield* Effect.promise(() => writeFile(path, out, { mode: 0o600 }));
    return count;
  }).pipe(Effect.orDie);

export interface Begun {
  readonly manifest: ThreadBundleV1;
}

/**
 * Freezes the thread's tree and records the move (no manifest yet): quick, so a route can answer
 * at once. Refused while anything runs (`busy`), while the card runs or is queued to merge
 * (`card-busy`), or while the thread already moves (`moving`).
 */
export const claimOut = (deps: SourceDeps, p: { readonly threadId: string; readonly moveId: string; readonly peer: MovePeer; readonly mode: Moves.MoveMode }) =>
  Effect.gen(function* () {
    const tree = yield* treeOf(p.threadId);
    if (Option.isNone(tree)) return yield* Effect.fail(refused("failed"));
    const { root, childIds } = tree.value;
    if (root.move !== undefined) return yield* Effect.fail(refused("moving"));
    const project = yield* Projects.get(root.projectId);
    if (Option.isNone(project)) return yield* Effect.fail(refused("failed"));
    const card = yield* Cards.byThread(root.id);
    if (Option.isSome(card)) {
      const merge = card.value.mergeState;
      if (deps.cardBusy(card.value.id) || (merge !== null && Cards.MERGE_QUEUE_STATES.includes(merge as never))) return yield* Effect.fail(refused("card-busy"));
    }
    const threadIds = [root.id, ...childIds];
    yield* deps.chat.claimForMove(threadIds).pipe(Effect.mapError(() => refused("busy")));
    yield* Effect.gen(function* () {
      for (const id of threadIds) yield* Moves.setThreadMove(id, "moving", p.peer);
      yield* Moves.insert({
        moveId: p.moveId,
        direction: "out",
        mode: p.mode,
        threadId: root.id,
        sourceThreadId: root.id,
        threadIds,
        title: root.title,
        peer: p.peer,
        state: "moving",
        bytesTotal: 0,
        manifest: null,
        now: Date.now(),
      });
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          for (const id of threadIds) {
            yield* Moves.setThreadMove(id, null, null);
            yield* deps.chat.setMoveHold(id, null);
          }
        }).pipe(Effect.ignore),
      ),
    );
    yield* deps.chat.workspaceChanged;
    return { title: root.title, threadId: root.id };
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/**
 * Builds a claimed move's bundle (staging, git capture, hashes) and stores its manifest. Slow for a
 * large worktree: a route runs it on a fiber of its own. A failure aborts the move (the threads
 * unfreeze) with the refusal as its error, which the puller reads when it asks again.
 */
export const buildOut = (deps: SourceDeps, moveId: string) =>
  Effect.gen(function* () {
    const claimed = yield* Moves.get(moveId, "out");
    if (claimed === null || claimed.state !== "moving" || claimed.threadId === null) return yield* Effect.fail(refused("failed"));
    if (claimed.manifest !== null) return JSON.parse(claimed.manifest) as ThreadBundleV1;
    const p = { moveId };
    const threadIds = threadIdsOf(claimed);
    const root = Option.getOrUndefined(yield* Threads.get(claimed.threadId));
    if (root === undefined) return yield* Effect.fail(refused("failed"));
    const project = yield* Projects.get(root.projectId);
    if (Option.isNone(project)) return yield* Effect.fail(refused("failed"));
    const card = yield* Cards.byThread(root.id);
    const mustSandbox = Option.isSome(card) && (yield* Cards.mustSandbox(card.value.id));
    const staging = stagingDir(deps.dataDir, "out", moveId);
    const built = yield* Effect.gen(function* () {
      yield* Effect.promise(() => ensureStaging(staging));
      const parts: { name: string; path: string }[] = [];
      // Threads and their messages.
      const threads: Array<ThreadBundleV1["threads"][number]> = [];
      const sessions: Array<ThreadBundleV1["sessions"][number]> = [];
      let sessionN = 0;
      for (const [i, id] of threadIds.entries()) {
        const row = Option.getOrUndefined(yield* Threads.get(id));
        if (row === undefined) continue;
        const messagesPart = `messages-${i}`;
        const count = yield* writeMessages(id, partPath(staging, messagesPart));
        parts.push({ name: messagesPart, path: partPath(staging, messagesPart) });
        const account = yield* accountRef(deps.accounts, row.accountId);
        if (row.agentSessionId !== null && !sessions.some((s) => s.sessionId === row.agentSessionId)) {
          const files = yield* Effect.promise(() => findSessionFiles(account.configDir, row.agentSessionId!));
          const entry: { rel: string; part: string }[] = [];
          for (const f of files) {
            const name = `session-${sessionN++}`;
            yield* Effect.promise(() => copyFile(f.path, partPath(staging, name)));
            parts.push({ name, path: partPath(staging, name) });
            entry.push({ rel: f.rel, part: name });
          }
          if (entry.length > 0) sessions.push({ sessionId: row.agentSessionId, files: entry });
        }
        threads.push({
          id: row.id,
          title: row.title,
          agent: row.agent,
          model: row.model,
          ...(row.effort === undefined ? {} : { effort: row.effort }),
          permissionMode: row.permissionMode,
          // 0101: a card that must stay sandboxed arrives so (its mark is not in the bundle).
          sandbox: mustSandbox ? "on" : row.sandbox,
          alwaysAllowedTools: [...row.alwaysAllowedTools],
          sessionId: row.agentSessionId,
          accountName: account.accountName,
          accountIsDefault: account.accountIsDefault,
          parentId: id === root.id ? null : root.id,
          hidden: row.hidden,
          pinned: row.pinnedAt !== undefined,
          ...(row.private === true ? {} : { shared: true }),
          origin: row.origin ?? null,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          messagesPart,
          messageCount: count,
        });
      }
      // Attachments: the threads' and the card's images, one part per distinct content.
      const sql = deps.sql;
      const cardId = Option.isSome(card) ? card.value.id : null;
      const attachmentRows = yield* sql<{ id: string; threadId: string | null; turnId: string | null; name: string; mime: string; kind: string; size: number; fileName: string; createdAt: string; card: number }>`
        SELECT a.id, a.thread_id AS threadId, a.turn_id AS turnId, a.name, a.mime, a.kind, a.size, a.file_name AS fileName,
          a.created_at AS createdAt,
          CASE WHEN EXISTS (SELECT 1 FROM card_attachments ca WHERE ca.attachment_id = a.id AND ca.card_id = ${cardId}) THEN 1 ELSE 0 END AS card
        FROM attachments a
        WHERE a.thread_id IN ${sql.in(threadIds)}
          OR a.id IN (SELECT attachment_id FROM card_attachments WHERE card_id = ${cardId})`.pipe(Effect.orDie);
      const attachments: Array<ThreadBundleV1["attachments"][number]> = [];
      for (const a of attachmentRows) {
        const file = join(deps.dataDir, "attachments", a.fileName);
        const hash = yield* Effect.promise(() => sha256File(file).catch(() => null));
        if (hash === null) continue;
        const name = `att-${hash}`;
        if (!parts.some((x) => x.name === name)) {
          yield* Effect.promise(() => copyFile(file, partPath(staging, name)));
          parts.push({ name, path: partPath(staging, name) });
        }
        attachments.push({ id: a.id, threadId: a.threadId, turnId: a.turnId, card: a.card === 1, name: a.name, mime: a.mime, kind: a.kind, size: a.size, createdAt: a.createdAt, part: name });
      }
      // Git: the worktree's branch and uncommitted work.
      const worktree = Option.getOrUndefined(yield* Worktrees.byThread(root.id)) ?? (cardId === null ? undefined : Option.getOrUndefined(yield* Worktrees.byCard(cardId)));
      let git: ThreadBundleV1["git"] = null;
      let worktreeId: string | null = null;
      if (worktree !== undefined && worktree.state === "active") {
        worktreeId = worktree.id;
        const slug = worktree.branch.replace(/^aftermath\//, "");
        const captured = yield* captureWorktree({ root: project.value.path, worktreePath: worktree.path, slug, storedBaseSha: worktree.baseSha, staging, moveId: p.moveId }).pipe(
          Effect.mapError((e: MoveGitRefused) => refused(e.reason)),
        );
        if (captured.bundleFile !== null) parts.push({ name: "repo.bundle", path: captured.bundleFile });
        git = {
          slug,
          baseSha: captured.baseSha,
          tipSha: captured.tipSha,
          wipSha: captured.wipSha,
          bundlePart: captured.bundleFile === null ? null : "repo.bundle",
          origin: worktree.origin,
          baseDirty: worktree.baseDirty,
        };
      }
      // The card: its fields, activity and run history (as lines on the target).
      let cardEntry: ThreadBundleV1["card"] = null;
      if (Option.isSome(card)) {
        const c = card.value;
        const account = yield* accountRef(deps.accounts, c.accountId);
        const activity = yield* CardActivity.list(c.id, CARD_ACTIVITY_MAX);
        const runs = yield* CardRuns.listForCard(c.id, CARD_RUNS_MAX);
        const deps_ = c.dependsOn ?? [];
        const depTitles: string[] = [];
        for (const d of deps_) {
          const dep = yield* Cards.get(d);
          if (Option.isSome(dep)) depTitles.push(dep.value.title);
        }
        const progress = yield* Cards.progress(c.id);
        cardEntry = {
          id: c.id,
          column: c.column,
          title: c.title,
          description: c.description,
          agent: c.agent,
          model: c.model,
          permissionMode: c.permissionMode,
          progress: progress ?? null,
          accountName: account.accountName,
          accountIsDefault: account.accountIsDefault,
          activity: activity.map((a) => ({ at: a.at, text: a.text, actor: a.actor === undefined ? null : JSON.stringify(a.actor) })),
          runs: runs.map((r) => ({ kind: r.kind, state: r.state, endedAt: r.endedAt })),
          dependsOnTitles: depTitles,
        };
      }
      const identity = yield* repoIdentity(project.value.path).pipe(Effect.mapError((e) => refused(e.reason)));
      const partList: Array<ThreadBundleV1["parts"][number]> = [];
      for (const part of parts) {
        partList.push({ name: part.name, size: yield* Effect.promise(() => sizeOf(part.path)), sha256: yield* Effect.promise(() => sha256File(part.path)) });
      }
      const manifest: ThreadBundleV1 = {
        version: 1,
        moveId: p.moveId,
        createdAt: new Date().toISOString(),
        source: deps.me(),
        repo: { rootCommits: identity.rootCommits, originUrl: identity.originUrl, name: project.value.name },
        git,
        threads,
        card: cardEntry,
        attachments,
        sessions,
        parts: partList,
      };
      yield* Effect.promise(() => writeFile(join(staging, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 }));
      const total = partList.reduce((n, x) => n + x.size, 0);
      // Cancelled while building (an abort or the stale sweep won the race): nothing is stored.
      const still = yield* Moves.get(moveId, "out");
      if (still?.state !== "moving") {
        yield* Effect.promise(() => removeStaging(staging));
        return yield* Effect.fail(refused("refused"));
      }
      // The worktree by id: "resumed" removes it even after the stub thread was deleted (which
      // clears `worktrees.thread_id`) or the card went with the commit (`worktrees.card_id`).
      yield* Moves.update(moveId, "out", { manifest: JSON.stringify(manifest), bytesTotal: total, worktreeId }, Date.now());
      return manifest;
    }).pipe(
      Effect.onError((cause) =>
        Effect.gen(function* () {
          const failure = Cause.findErrorOption(cause);
          const reason = Option.isSome(failure) && failure.value instanceof ThreadMoveRefused ? failure.value.reason : "failed";
          yield* abortOut(deps, moveId, reason);
        }).pipe(Effect.ignore),
      ),
    );
    return built;
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/** Claim and build in one go (the push: it runs on this machine's own runner). */
export const beginOut = (deps: SourceDeps, p: { readonly threadId: string; readonly moveId: string; readonly peer: MovePeer; readonly mode: Moves.MoveMode }) =>
  Effect.gen(function* () {
    yield* claimOut(deps, p);
    const manifest = yield* buildOut(deps, p.moveId);
    return { manifest } satisfies Begun;
  });

/** The tree's thread ids as the manifest recorded them. */
const threadIdsOf = (row: Moves.MoveRow): string[] => {
  try {
    if (row.threadIds !== null) return (JSON.parse(row.threadIds) as unknown[]).filter((x): x is string => typeof x === "string");
    const manifest = JSON.parse(row.manifest ?? "{}") as { threads?: { id: string }[] };
    return (manifest.threads ?? []).map((t) => t.id);
  } catch {
    return row.threadId === null ? [] : [row.threadId];
  }
};

/** Abort: the threads unfreeze, the staging goes. Idempotent; a committed move stays committed. */
export const abortOut = (deps: SourceDeps, moveId: string, error: string | null) =>
  Effect.gen(function* () {
    const row = yield* Moves.get(moveId, "out");
    if (row === null || row.state !== "moving") return row?.state === "aborted";
    for (const id of threadIdsOf(row)) {
      yield* Moves.setThreadMove(id, null, null);
      yield* deps.chat.setMoveHold(id, null);
    }
    yield* Moves.update(moveId, "out", { state: "aborted", error }, Date.now());
    yield* Effect.promise(() => removeStaging(stagingDir(deps.dataDir, "out", moveId)));
    yield* deps.chat.workspaceChanged;
    return true;
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/**
 * Commit: the threads become read-only links to `peer`, their sessions are let go, the card goes
 * (the target has it). Idempotent: a committed move answers true again.
 */
export const commitOut = (deps: SourceDeps, moveId: string, peer: MovePeer, targetThreadId: string | null) =>
  Effect.gen(function* () {
    const row = yield* Moves.get(moveId, "out");
    if (row === null) return false;
    if (row.state === "committed" || row.state === "done") return true;
    if (row.state !== "moving") return false;
    const sql = yield* SqlClient.SqlClient;
    const ids = threadIdsOf(row);
    let projectId: string | null = null;
    yield* sql.withTransaction(
      Effect.gen(function* () {
        for (const id of ids) {
          yield* Moves.setThreadMove(id, "moved", peer);
          yield* sql`UPDATE threads SET agent_session_id = NULL WHERE id = ${id}`;
        }
        const card = row.threadId === null ? Option.none() : yield* Cards.byThread(row.threadId);
        if (Option.isSome(card)) {
          projectId = card.value.projectId;
          yield* Cards.remove(card.value.id);
        }
        yield* Moves.update(moveId, "out", { state: "committed", error: null, peerThreadId: targetThreadId }, Date.now());
      }),
    ).pipe(Effect.orDie);
    for (const id of ids) yield* deps.chat.setMoveHold(id, "moved");
    yield* Effect.promise(() => removeStaging(stagingDir(deps.dataDir, "out", moveId)));
    if (projectId !== null) yield* deps.boardChanged(projectId);
    yield* deps.chat.workspaceChanged;
    return true;
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/** After the target's first resumed turn: the worktree goes, its branch stays. Idempotent. */
export const resumedOut = (deps: SourceDeps, moveId: string) =>
  Effect.gen(function* () {
    const row = yield* Moves.get(moveId, "out");
    if (row === null || (row.state !== "committed" && row.state !== "done")) return false;
    if (row.worktreeRemoved) return true;
    // By the id the bundle recorded: the `moved` stub may have been deleted since (which clears
    // `worktrees.thread_id`). Moves recorded before that column look it up by thread.
    const worktree =
      row.worktreeId !== null ? yield* Worktrees.get(row.worktreeId) : row.threadId !== null ? yield* Worktrees.byThread(row.threadId) : Option.none();
    if (Option.isSome(worktree) && worktree.value.state === "active") {
      const project = yield* Projects.get(worktree.value.projectId);
      if (Option.isSome(project)) {
        const removed = yield* removeWorktree(project.value.path, worktree.value.path, worktree.value.branch, { force: true, deleteBranch: false }).pipe(Effect.exit);
        if (removed._tag === "Failure") return false;
        yield* Worktrees.setState(worktree.value.id, "active", "removed");
      }
    }
    yield* Moves.update(moveId, "out", { state: "done", resumed: true, worktreeRemoved: true }, Date.now());
    yield* deps.chat.workspaceChanged;
    return true;
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));
