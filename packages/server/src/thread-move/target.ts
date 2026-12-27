import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  ACCOUNT_KINDS,
  type AccountKind,
  Actor,
  EventBody,
  MEDIA_TYPES,
  MOVE_COPY,
  type MovePeer,
  type MoveRefusal,
  MoveMessageLine,
  type MoveStartMessage,
  type ThreadBundleV1,
  ThreadMoveRefused,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import { SqlClient } from "effect/sql";
import type { AccountServiceShape } from "../accounts/account-service.js";
import type { ChatServiceShape } from "../chat/chat-service.js";
import { writeSessionFiles } from "../chat/session-bundle.js";
import * as Cards from "../db/cards.js";
import * as Projects from "../db/projects.js";
import * as Moves from "../db/thread-moves.js";
import { type Applied, applyBundle, makeRepo, MoveGitRefused, repoIdentity, rollbackApply } from "../git/move.js";
import { rankAt } from "../kanban/ranks.js";
import { boundFileName } from "../media/attachment-store.js";
import { SNIFF_BYTES, sniffHead } from "../media/sniff.js";
import { partPath, removeStaging, stagingDir } from "./staging.js";

/*
 * Thread move, the target's side (spec §Two phases): the staged bundle becomes this machine's
 * threads (new ids), card, worktree and session, all `arriving` until the source commits; then
 * usable. Nothing in the bundle is trusted: bodies are decoded, attachments re-sniffed, the
 * project, accounts and paths chosen here.
 */

const HANDOFF_MAX = 8_000;
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(EventBody));
const decodeActor = Schema.decodeUnknownSync(Schema.fromJsonString(Actor));
const decodeLine = Schema.decodeUnknownSync(Schema.fromJsonString(MoveMessageLine));

export interface TargetDeps {
  readonly sql: SqlClient.SqlClient;
  readonly chat: ChatServiceShape;
  readonly accounts: AccountServiceShape;
  readonly dataDir: string;
  /** Realpath of the attachments dir. */
  readonly attachmentsDir: string;
  readonly me: () => MovePeer;
  readonly boardChanged: (projectId: string) => Effect.Effect<void>;
  /** An Aftermath Cloud host: where a project it does not have yet is made. */
  readonly projectsFolder?: () => Promise<string>;
}

/** The seq of the notice that a thread moved here, right after its history; null: it has none, and no notice. */
const noticeSeq = (rows: ReadonlyArray<{ readonly seq: number }>): number | null => {
  const last = rows.at(-1);
  return last === undefined ? null : last.seq + 1;
};

/** What an import made, for its rollback. */
export interface Imported {
  readonly projectId: string;
  readonly projectRoot: string;
  readonly threadIds: ReadonlyArray<string>;
  readonly rootThreadId: string;
  readonly cardId: string | null;
  readonly applied: Applied | null;
  readonly tipSha: string | null;
  readonly attachmentFiles: ReadonlyArray<string>;
  /** Session files the import made in the accounts' config dirs (never one it overwrote). */
  readonly sessionFiles?: ReadonlyArray<string>;
  /** What the root thread is sent once it is this machine's (attachment ids: the ones made here). */
  readonly start?: ReadonlyArray<MoveStartMessage>;
  /** From which of them on they are held back, and by what. */
  readonly startPause?: NonNullable<ThreadBundleV1["startPause"]>;
  /** The root's last event of the import: what follows is what it did here. */
  readonly startSeq?: number;
  /** Those attachments' ids here → on the source, which has them already. */
  readonly sentIds?: Readonly<Record<string, string>>;
}

const refused = (reason: MoveRefusal) => new ThreadMoveRefused({ reason });

/** The project holding this repository: a root commit in common, the origin URL and the name breaking ties. */
export const findProject = (repo: ThreadBundleV1["repo"]) =>
  Effect.gen(function* () {
    const projects = yield* Projects.list();
    const matches: { id: string; path: string; score: number }[] = [];
    for (const p of projects) {
      const id = yield* repoIdentity(p.path).pipe(Effect.option);
      if (Option.isNone(id) || !id.value.rootCommits.some((c) => repo.rootCommits.includes(c))) continue;
      const score = (repo.originUrl !== null && id.value.originUrl === repo.originUrl ? 2 : 0) + (p.name === repo.name ? 1 : 0);
      matches.push({ id: p.id, path: p.path, score });
    }
    matches.sort((a, b) => b.score - a.score);
    return matches[0] === undefined ? Option.none() : Option.some({ id: matches[0].id, path: matches[0].path });
  });

/** The account of the same name here (a live Claude account), else the default. */
export const mapAccount = (accounts: AccountServiceShape, name: string | null, isDefault: boolean) =>
  Effect.gen(function* () {
    const fallback = yield* accounts.defaultFor("claude");
    if (isDefault || name === null) return fallback;
    const all = yield* accounts.list();
    return all.find((a) => a.kind === "claude" && a.name === name) ?? fallback;
  });

/**
 * AFT-644: whether this machine can run a chat of `agent`: its default account's CLI is not known
 * to be signed out (a check that cannot tell, or an agent without accounts, does not refuse).
 */
export const agentSignedIn = (accounts: Pick<AccountServiceShape, "defaultFor" | "checkLogin">, agent: string) =>
  Effect.gen(function* () {
    if (!(ACCOUNT_KINDS as ReadonlyArray<string>).includes(agent)) return true;
    const account = yield* accounts.defaultFor(agent as AccountKind);
    const checked = yield* accounts.checkLogin(account.id).pipe(Effect.orElseSucceed(() => account));
    return checked.status !== "needs-login";
  });

/** Replaces every JSON string equal to an old attachment id by its new id. */
export const remapIds = (value: unknown, ids: ReadonlyMap<string, string>): unknown => {
  if (typeof value === "string") return ids.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => remapIds(v, ids));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = remapIds(v, ids);
    return out;
  }
  return value;
};

const readLines = (path: string): Promise<string[]> =>
  new Promise((resolve, reject) => {
    const lines: string[] = [];
    const input = createReadStream(path, { encoding: "utf8" });
    input.once("error", reject);
    const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    reader.on("line", (l) => {
      if (l.trim() !== "") lines.push(l);
    });
    reader.once("close", () => resolve(lines));
  });

/** The last exchanges as plain text, newest kept, at most `HANDOFF_MAX` characters. */
export const handoffOf = (lines: ReadonlyArray<{ readonly turnId: string; readonly body: EventBody }>): string => {
  const turns: { turnId: string; user: string; assistant: string }[] = [];
  for (const { turnId, body } of lines) {
    let turn = turns[turns.length - 1];
    if (turn === undefined || turn.turnId !== turnId) {
      turn = { turnId, user: "", assistant: "" };
      turns.push(turn);
    }
    if (body.type === "user-message") turn.user += body.text;
    if (body.type === "text-delta" && body.parentToolCallId === undefined) turn.assistant += body.text;
  }
  const blocks: string[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i]!;
    const block = `${t.user === "" ? "" : `User: ${t.user.trim()}\n`}${t.assistant === "" ? "" : `Assistant: ${t.assistant.trim()}\n`}`;
    if (block === "") continue;
    if (used + block.length > HANDOFF_MAX) {
      if (blocks.length === 0) blocks.unshift(block.slice(block.length - HANDOFF_MAX));
      break;
    }
    blocks.unshift(block);
    used += block.length;
  }
  return blocks.join("\n");
};

const fill = (template: string, values: Record<string, string>) => template.replace(/\{(\w+)\}/g, (_, k: string) => values[k] ?? "");

/**
 * An Aftermath Cloud host makes a project it does not have from the bundle's whole history. It stays
 * when the import fails later: the next try finds it. Anywhere else: none (the person picks folders there).
 */
const makeProject = (deps: TargetDeps, manifest: ThreadBundleV1) =>
  Effect.gen(function* () {
    const { head, name, originUrl } = manifest.repo;
    const part = manifest.git?.bundlePart ?? null;
    if (deps.projectsFolder === undefined || head === undefined || part === null) return Option.none<{ id: string; path: string }>();
    const parent = yield* Effect.promise(deps.projectsFolder);
    const path = yield* makeRepo({ parent, name, head, originUrl, bundleFile: partPath(stagingDir(deps.dataDir, "in", manifest.moveId), part) }).pipe(Effect.mapError((e) => refused(e.reason)));
    const project = yield* deps.chat.addProject(path).pipe(
      Effect.mapError(() => refused("failed")),
      Effect.onError(() => Effect.promise(() => rm(path, { recursive: true, force: true }).catch(() => undefined))),
    );
    return Option.some({ id: project.id, path: project.path });
  });

/**
 * Imports a staged bundle. Refused (nothing changed) when no project here has the repository, the
 * git state cannot land, or a part is malformed; every partial step is undone on failure.
 */
export const importBundle = (
  deps: TargetDeps,
  manifest: ThreadBundleV1,
  /**
   * Written in the import's own transaction (the move's row says `imported`): the rows and the
   * record commit together, so a crash or a cancel never leaves rows nothing knows of, and a
   * restart never imports twice.
   */
  record: (imported: Imported) => Effect.Effect<void, never, SqlClient.SqlClient> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const staging = stagingDir(deps.dataDir, "in", manifest.moveId);
    const part = (name: string) => partPath(staging, name);
    const found = yield* findProject(manifest.repo);
    const project = Option.isSome(found) ? found : yield* makeProject(deps, manifest);
    if (Option.isNone(project)) return yield* Effect.fail(refused("no-project"));
    const { id: projectId, path: projectRoot } = project.value;
    const root = manifest.threads[0]!;

    // Messages first (pure reads): a malformed body refuses before anything is written.
    const messages = new Map<string, Array<{ seq: number; turnId: string; at: string; body: EventBody; actor: Actor | null }>>();
    for (const t of manifest.threads) {
      const lines = yield* Effect.tryPromise({ try: () => readLines(part(t.messagesPart)), catch: () => refused("refused") });
      const decoded: Array<{ seq: number; turnId: string; at: string; body: EventBody; actor: Actor | null }> = [];
      for (const raw of lines) {
        const parsed = yield* Effect.try({
          try: () => {
            const line = decodeLine(raw);
            const body = decodeBody(line.body);
            if (body.type !== line.type) throw new Error("type");
            return { seq: line.seq, turnId: line.turnId, at: line.at, body, actor: line.actor === null ? null : decodeActor(line.actor) };
          },
          catch: () => refused("refused"),
        });
        decoded.push(parsed);
      }
      messages.set(t.id, decoded);
    }

    // Git (the worktree), then everything else; undone on any later failure.
    let applied: Applied | null = null;
    const attachmentFiles: string[] = [];
    const sessionFiles: string[] = [];
    /** Set once the transaction committed: from then on the rows and their files stand. */
    let committed = false;
    const undo = Effect.gen(function* () {
      if (committed) return;
      for (const f of [...attachmentFiles, ...sessionFiles]) yield* Effect.promise(() => rm(f, { force: true }));
      if (applied !== null && manifest.git !== null) yield* rollbackApply(projectRoot, applied, manifest.git.tipSha);
    });
    return yield* Effect.gen(function* () {
      if (manifest.git !== null) {
        const g = manifest.git;
        const sql = yield* SqlClient.SqlClient;
        const taken = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM worktrees
          WHERE project_id = ${projectId} AND branch = ${`aftermath/${g.slug}`} AND state NOT IN ('removed','stale')`.pipe(Effect.orDie);
        if ((taken[0]?.n ?? 0) > 0) return yield* Effect.fail(refused("slug-taken"));
        applied = yield* applyBundle({
          root: projectRoot,
          slug: g.slug,
          baseSha: g.baseSha,
          tipSha: g.tipSha,
          wipSha: g.wipSha,
          bundleFile: g.bundlePart === null ? null : part(g.bundlePart),
        }).pipe(Effect.mapError((e: MoveGitRefused) => refused(e.reason)));
      }
      const cwd = applied === null ? projectRoot : (applied as Applied).path;

      // Ids made here.
      const threadIds = new Map(manifest.threads.map((t) => [t.id, randomUUID()] as const));
      const attachmentIds = new Map(manifest.attachments.map((a) => [a.id, randomUUID()] as const));

      // Attachments: re-sniffed, copied into the store under their new ids.
      const attachmentRows: Array<{ id: string; threadId: string | null; turnId: string | null; card: boolean; name: string; mime: string; kind: string; size: number; fileName: string; createdAt: string }> = [];
      const stored = new Set<string>();
      for (const a of manifest.attachments) {
        const from = part(a.part);
        const head = yield* Effect.promise(async () => {
          const handle = await open(from, "r");
          try {
            const buf = new Uint8Array(SNIFF_BYTES);
            const { bytesRead } = await handle.read(buf, 0, buf.byteLength, 0);
            return buf.subarray(0, bytesRead);
          } finally {
            await handle.close();
          }
        });
        const sniffed = yield* Effect.promise(() => sniffHead(head));
        if (sniffed === null) continue;
        const id = attachmentIds.get(a.id)!;
        const threadId = a.threadId === null ? null : (threadIds.get(a.threadId) ?? null);
        // A sent one goes into its thread's folder (the only part its sandboxed turns may read).
        const flatName = `${id}.${MEDIA_TYPES[sniffed.mime]}`;
        const fileName = threadId === null ? flatName : boundFileName(threadId, flatName);
        const to = join(deps.attachmentsDir, fileName);
        yield* Effect.promise(() => mkdir(dirname(to), { recursive: true, mode: 0o700 }).then(() => copyFile(from, to)));
        attachmentFiles.push(to);
        stored.add(a.id);
        attachmentRows.push({
          id,
          threadId,
          turnId: a.turnId,
          card: a.card,
          name: a.name,
          mime: sniffed.mime,
          kind: sniffed.kind,
          size: a.size,
          fileName,
          createdAt: a.createdAt,
        });
      }

      // Accounts and sessions.
      const accountOf = new Map<string, string>();
      for (const t of manifest.threads) {
        const account = yield* mapAccount(deps.accounts, t.accountName, t.accountIsDefault);
        accountOf.set(t.id, account.id);
        const session = t.sessionId === null ? undefined : manifest.sessions.find((s) => s.sessionId === t.sessionId);
        if (session !== undefined) {
          yield* Effect.tryPromise({
            try: () => writeSessionFiles(account.configDir, cwd, session.files.map((f) => ({ rel: f.rel, from: part(f.part) })), sessionFiles),
            catch: () => refused("failed"),
          });
        }
      }

      const peer = manifest.source;
      const movedNote = fill(applied === null ? MOVE_COPY.rootChatNotice : MOVE_COPY.arrivedNotice, { name: peer.name, cwd });
      const agentNote = (handoff: string) =>
        JSON.stringify({
          note: `This conversation was moved from ${peer.name} to ${deps.me().name}. The working directory is now ${cwd}.`,
          handoff,
        });
      const cardEntry = manifest.card;
      const cardId = cardEntry === null ? null : randomUUID();
      const imported: Imported = {
        projectId,
        projectRoot,
        threadIds: [...threadIds.values()],
        rootThreadId: threadIds.get(root.id)!,
        cardId,
        applied,
        tipSha: manifest.git?.tipSha ?? null,
        attachmentFiles,
        sessionFiles,
        startSeq: noticeSeq(messages.get(root.id) ?? []) ?? 0,
        ...(manifest.start === undefined
          ? {}
          : {
              start: manifest.start.map((m) => ({ text: m.text, attachments: m.attachments.flatMap((id) => (stored.has(id) ? [attachmentIds.get(id)!] : [])) })),
              ...(manifest.startPause === undefined ? {} : { startPause: manifest.startPause }),
              sentIds: Object.fromEntries(manifest.start.flatMap((m) => m.attachments.map((id) => [attachmentIds.get(id)!, id]))),
            }),
      };
      const sql = yield* SqlClient.SqlClient;
      const now = new Date().toISOString();
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            for (const t of manifest.threads) {
              const id = threadIds.get(t.id)!;
              const rows = messages.get(t.id) ?? [];
              const handoff = handoffOf(rows);
              yield* sql`INSERT INTO threads (id, project_id, title, agent, model, effort, permission_mode, agent_session_id, always_allowed_tools,
                  account_id, sandbox, created_at, updated_at, pinned_at, parent_thread_id, hidden_at, origin, shared_at, move_state, moved_to, agent_note)
                VALUES (${id}, ${projectId}, ${t.title}, ${t.agent}, ${t.model}, ${t.effort ?? null}, ${t.permissionMode}, ${t.sessionId},
                  ${JSON.stringify(t.alwaysAllowedTools)}, ${accountOf.get(t.id)!}, ${t.sandbox}, ${t.createdAt}, ${now},
                  ${t.pinned ? now : null}, ${t.parentId === null ? null : threadIds.get(t.parentId)!}, ${t.hidden ? Date.now() : null},
                  ${t.origin ?? "aftermath"}, ${t.shared === true ? now : null}, 'arriving', ${JSON.stringify(peer)}, ${agentNote(handoff)})`;
              for (const m of rows) {
                const body = remapIds(m.body, attachmentIds) as EventBody;
                yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at, actor)
                  VALUES (${id}, ${m.seq}, ${m.turnId}, ${body.type}, ${JSON.stringify(body)}, ${m.at}, ${m.actor === null ? null : JSON.stringify(m.actor)})`;
              }
              // Where the transcript says the chat moved: at the end of its last turn, as a turn of its
              // own would never end. A thread that begins here has nothing to say it after.
              const noted = noticeSeq(rows);
              if (noted !== null) {
                yield* sql`INSERT INTO messages (thread_id, seq, turn_id, type, body, at)
                  VALUES (${id}, ${noted}, ${rows.at(-1)!.turnId}, 'notice', ${JSON.stringify({ type: "notice", text: movedNote })}, ${now})`;
              }
            }
            for (const a of attachmentRows) {
              yield* sql`INSERT INTO attachments (id, thread_id, turn_id, name, mime, kind, size, file_name, created_at, account_id)
                VALUES (${a.id}, ${a.threadId}, ${a.threadId === null ? null : a.turnId}, ${a.name}, ${a.mime}, ${a.kind}, ${a.size}, ${a.fileName}, ${a.createdAt}, NULL)`;
            }
            if (cardEntry !== null && cardId !== null) {
              const account = yield* mapAccount(deps.accounts, cardEntry.accountName, cardEntry.accountIsDefault);
              const ranks = yield* Cards.neighbours(projectId, cardEntry.column);
              yield* Cards.insert({
                id: cardId,
                projectId,
                column: cardEntry.column,
                rank: rankAt(ranks, ranks.length),
                title: cardEntry.title,
                description: cardEntry.description,
                agent: cardEntry.agent,
                model: cardEntry.model,
                permissionMode: cardEntry.permissionMode,
                accountId: account.id,
                // 0101: whether it must stay sandboxed is not in the bundle; its thread's sandbox says it.
                keepSandboxed: root.sandbox === "on",
              });
              yield* Cards.setThread(cardId, threadIds.get(root.id)!);
              if (manifest.git !== null) yield* Cards.setSlug(cardId, manifest.git.slug);
              if (cardEntry.progress !== null) yield* Cards.setProgress(cardId, cardEntry.progress);
              // Arrives paused: nothing starts a card that needs attention (Backlog and Done never start).
              if (cardEntry.column !== "backlog" && cardEntry.column !== "done") yield* Cards.setAttention(cardId, "interrupted", null);
              for (const line of cardEntry.activity) {
                yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor) VALUES (${randomUUID()}, ${cardId}, ${line.at}, ${line.text}, ${line.actor})`;
              }
              for (const run of cardEntry.runs) {
                yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor)
                  VALUES (${randomUUID()}, ${cardId}, ${run.endedAt ?? now}, ${fill(MOVE_COPY.runLine, { name: peer.name, kind: run.kind, state: run.state })}, NULL)`;
              }
              if (cardEntry.dependsOnTitles.length > 0) {
                yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor)
                  VALUES (${randomUUID()}, ${cardId}, ${now}, ${fill(MOVE_COPY.dependsDropped, { name: peer.name, titles: cardEntry.dependsOnTitles.join(", ") })}, NULL)`;
              }
              yield* sql`INSERT INTO card_activity (id, card_id, at, text, actor)
                VALUES (${randomUUID()}, ${cardId}, ${now}, ${fill(MOVE_COPY.arrivedActivity, { name: peer.name })}, NULL)`;
              let position = 0;
              for (const a of attachmentRows.filter((x) => x.card)) {
                yield* sql`INSERT INTO card_attachments (card_id, attachment_id, position) VALUES (${cardId}, ${a.id}, ${position})`;
                position += 1;
              }
            }
            if (applied !== null && manifest.git !== null) {
              const done = applied as Applied;
              // A thread that comes back lands on the folder it left: the read-only link here still
              // names it, though its worktree is gone. That row lets the path go (it is UNIQUE).
              yield* sql`UPDATE worktrees SET path = path || '#released:' || id
                WHERE path = ${done.path} AND state = 'removed'
                  AND (thread_id IS NULL OR thread_id IN (SELECT id FROM threads WHERE move_state = 'moved'))`;
              yield* sql`INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, origin)
                VALUES (${randomUUID()}, ${projectId}, ${cardId}, ${threadIds.get(root.id)!}, ${done.path}, ${done.branch}, NULL,
                  ${manifest.git.baseSha}, ${manifest.git.baseDirty ? 1 : 0}, 'active', ${now}, ${cardEntry === null ? manifest.git.origin : "card"})`;
            }
            yield* record(imported);
          }),
        )
        .pipe(Effect.mapError(() => refused("failed")));
      committed = true;

      for (const id of threadIds.values()) yield* deps.chat.setMoveHold(id, "arriving");
      yield* deps.chat.workspaceChanged;
      if (cardId !== null) yield* deps.boardChanged(projectId);
      return imported;
    }).pipe(Effect.onError(() => undo));
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/** The source committed: the threads are this machine's now. */
export const finalizeIn = (deps: TargetDeps, imported: Imported) =>
  Effect.gen(function* () {
    for (const id of imported.threadIds) {
      yield* Moves.setThreadMove(id, null, null);
      yield* deps.chat.setMoveHold(id, null);
    }
    yield* deps.chat.workspaceChanged;
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

/** The move was cancelled after the import: everything it made goes (a branch it made too). */
export const rollbackIn = (deps: TargetDeps, imported: Imported) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          if (imported.cardId !== null) yield* Cards.remove(imported.cardId);
          yield* sql`DELETE FROM worktrees WHERE thread_id IN ${sql.in(imported.threadIds)}`;
          yield* sql`DELETE FROM threads WHERE id IN ${sql.in(imported.threadIds)}`;
        }),
      )
      .pipe(Effect.orDie);
    for (const id of imported.threadIds) yield* deps.chat.setMoveHold(id, null);
    for (const f of [...imported.attachmentFiles, ...(imported.sessionFiles ?? [])]) yield* Effect.promise(() => rm(f, { force: true }));
    if (imported.applied !== null && imported.tipSha !== null) yield* rollbackApply(imported.projectRoot, imported.applied, imported.tipSha);
    yield* deps.chat.workspaceChanged;
    if (imported.cardId !== null) yield* deps.boardChanged(imported.projectId);
  }).pipe(Effect.provideService(SqlClient.SqlClient, deps.sql));

export const readManifest = (dataDir: string, moveId: string) =>
  Effect.promise(() => readFile(join(stagingDir(dataDir, "in", moveId), "manifest.json"), "utf8").catch(() => null));

export const dropStagingIn = (dataDir: string, moveId: string) => Effect.promise(() => removeStaging(stagingDir(dataDir, "in", moveId)));
