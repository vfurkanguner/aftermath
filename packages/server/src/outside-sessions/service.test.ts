import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Account, AccountInvalid, AccountNotFound } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { AccountService, type AccountServiceShape } from "../accounts/account-service.js";
import { ChatService, type ChatServiceShape, toThread } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { elsewhereOf, FORKED_NOTICE, IMPORT_MESSAGES_MAX, makeOutsideSessions, TRUNCATED_NOTICE } from "./service.js";
import type { ReaderAccount, SessionInfo, SessionMessage, SessionReader } from "./worker.js";
import type { CodexHistoryTurn, CodexThreadSummary } from "@aftermath/agent-codex";

/** Agent import (spec §4): list filters, preview masking, import in place or forked, idempotent. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = Date.parse("2026-12-06T12:00:00.000Z");
/** A fake GitHub token, built so no literal in the source matches the secret patterns. */
const KEY = "ghp" + "_" + "a1B2c3D4e5".repeat(3) + "f6G7h8";
const IDLE = "11111111-1111-4111-8111-111111111111";
const LIVE = "22222222-2222-4222-8222-222222222222";
const LINKED = "33333333-3333-4333-8333-333333333333";
const IN_WORKTREE = "44444444-4444-4444-8444-444444444444";
/** Ran in a sibling git worktree of the repo (`../repo-feat`). */
const SIBLING = "55555555-5555-4555-8555-555555555555";
/** Held by a chat of another project. */
const OTHER_PROJECT = "66666666-6666-4666-8666-666666666666";
/** A live session on an account a chat cannot be made on. */
const ON_BROKEN = "77777777-7777-4777-8777-777777777777";
/** Longer than an import keeps. */
const LONG = "88888888-8888-4888-8888-888888888888";

const account = (id: string, configDir: string | null, kind: "claude" | "codex" = "claude"): Account =>
  ({ id, kind, name: id, configDir }) as unknown as Account;

/** Codex threads (agent session search): idle in the root, in a subfolder, outside, live, held, a card's. */
const CX_IDLE = "019a0000-0000-7000-8000-000000000001";
const CX_SUB = "019a0000-0000-7000-8000-000000000002";
const CX_OUTSIDE = "019a0000-0000-7000-8000-000000000003";
const CX_LIVE = "019a0000-0000-7000-8000-000000000004";
const CX_HELD = "019a0000-0000-7000-8000-000000000005";
const CX_CARD = "019a0000-0000-7000-8000-000000000006";

const codexThreads = (root: string, dir: string): ReadonlyArray<CodexThreadSummary> => [
  { id: CX_IDLE, cwd: root, title: `Fix login ${KEY}`, updatedAtMs: NOW - 60 * 60_000 },
  { id: CX_SUB, cwd: join(root, "web"), title: "web work", updatedAtMs: NOW - 50 * 60_000 },
  { id: CX_OUTSIDE, cwd: join(dir, "elsewhere"), title: "other repo", updatedAtMs: NOW - 40 * 60_000 },
  { id: CX_LIVE, cwd: root, title: "busy", updatedAtMs: NOW - 30_000 },
  { id: CX_HELD, cwd: root, title: "held", updatedAtMs: NOW - 60 * 60_000 },
  { id: CX_CARD, cwd: join(root, ".aftermath", "worktrees", "card-y"), title: "card", updatedAtMs: NOW - 60 * 60_000 },
];

const codexHistory: ReadonlyArray<CodexHistoryTurn> = [
  { id: "t1", at: "2026-12-06T10:00:00.000Z", user: `why does login time out? ${KEY}`, assistant: ["Raised the login timeout to 30s.", "Done."] },
];

interface Calls {
  readonly listed: Array<string | null>;
  /** Codex listings and reads (by account id, thread id). */
  readonly codexListed: string[];
  readonly codexRead: string[];
  readonly forked: string[];
  /** Sessions read whole for an import (`tail`) and from the start (`messages`, the preview). */
  readonly tailed: string[];
  readonly read: string[];
}

const messagesFor = (id: string): SessionMessage[] => [
  { type: "user", uuid: `${id}-u`, session_id: id, message: { role: "user", content: `deploy with ${KEY}` }, parent_tool_use_id: null },
  { type: "assistant", uuid: `${id}-a`, session_id: id, message: { content: [{ type: "text", text: "Deployed." }] }, parent_tool_use_id: null },
];

const fakeReader = (root: string, calls: Calls, sessions: Record<string, SessionInfo[]>): SessionReader => ({
  list: async (a: ReaderAccount) => {
    calls.listed.push(a.configDir);
    return sessions[a.configDir ?? "default"] ?? [];
  },
  info: async (a: ReaderAccount, dir: string, id: string) =>
    dir === root ? ((sessions[a.configDir ?? "default"] ?? []).find((s) => s.sessionId === id) ?? null) : null,
  messages: async (_a, _dir, id, limit) => {
    calls.read.push(id);
    return limit > 0 ? messagesFor(id).slice(0, limit) : messagesFor(id);
  },
  tail: async (_a, _dir, id, max) => {
    calls.tailed.push(id);
    const all = id === LONG ? Array.from({ length: IMPORT_MESSAGES_MAX / 2 + 3 }, () => messagesFor(id)).flat() : messagesFor(id);
    return { messages: all.length > max ? all.slice(-max) : all, total: all.length };
  },
  fork: async (_a, _dir, id) => {
    calls.forked.push(id);
    return `fork-of-${id.slice(0, 8)}`;
  },
});

const run = <A>(
  body: (
    svc: Effect.Success<ReturnType<typeof makeOutsideSessions>>,
    ctx: { readonly projectId: string; readonly root: string; readonly calls: Calls },
  ) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "outside-service-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const calls: Calls = { listed: [], forked: [], tailed: [], read: [], codexListed: [], codexRead: [] };
  const program = Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "repo", path: root });
    const db = yield* Effect.context<SqlClient.SqlClient>();
    // An Aftermath chat already holding LINKED.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
      VALUES ('own', ${project.id}, 'own', 'claude', 'default', 'auto', ${LINKED}, '2026-01-01', '2026-01-01')`;
    // An Aftermath Codex chat already holding CX_HELD.
    yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
      VALUES ('own-codex', ${project.id}, 'own codex', 'codex', 'default', 'auto', ${CX_HELD}, '2026-01-01', '2026-01-01')`;
    // Another project whose chat holds OTHER_PROJECT.
    const other = yield* Projects.insertOrGet({ name: "other", path: join(dir, "other") });
    yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
      VALUES ('elsewhere-chat', ${other.id}, 'x', 'claude', 'default', 'auto', ${OTHER_PROJECT}, '2026-01-01', '2026-01-01')`;
    const sessions: Record<string, SessionInfo[]> = {
      default: [
        { sessionId: IDLE, summary: `Deploy ${KEY}`, lastModified: NOW - 10 * 60_000, gitBranch: "main", cwd: root },
        { sessionId: LINKED, summary: "mine", lastModified: NOW - 60_000, cwd: root },
        { sessionId: IN_WORKTREE, summary: "card", lastModified: NOW - 60_000, cwd: join(root, ".aftermath", "worktrees", "card-x") },
        { sessionId: "../../etc", summary: "bad id", lastModified: NOW, cwd: root },
        { sessionId: SIBLING, summary: "feature work", lastModified: NOW - 20 * 60_000, gitBranch: "feat", cwd: join(dir, "repo-feat") },
        { sessionId: OTHER_PROJECT, summary: "held", lastModified: NOW - 60_000, cwd: root },
        { sessionId: LONG, summary: "long", lastModified: NOW - 30 * 60_000, cwd: root },
      ],
      "/cfg/broken": [{ sessionId: ON_BROKEN, summary: "broken", lastModified: NOW - 10_000, cwd: root }],
      "/cfg/work": [{ sessionId: LIVE, summary: "Live one", customTitle: "Renamed", lastModified: NOW - 30_000, cwd: root }],
    };
    const chat = {
      importThread: (p: Parameters<ChatServiceShape["importThread"]>[0]) =>
        Threads.insertImported({
          id: `t-${p.originSessionId.slice(0, 4)}`,
          projectId: p.projectId,
          title: p.title,
          agent: p.agent ?? "claude",
          model: "default",
          permissionMode: "auto",
          accountId: p.accountId,
          sandbox: "on",
          sessionId: p.sessionId,
          originSessionId: p.originSessionId,
          turns: p.turns,
        }).pipe(Effect.provideContext(db), Effect.map((row) => ({ ...row, status: "idle" as const }))),
    } as unknown as ChatServiceShape;
    // `broken` is listed but a chat cannot be made on it (its context fails, as a removed one's does).
    const all = [account("claude-default", null), account("work", "/cfg/work"), account("broken", "/cfg/broken"), account("codex-default", null, "codex")];
    const accounts = {
      list: () => Effect.succeed(all),
      get: (id: string) => {
        const found = all.find((a) => a.id === id);
        return found === undefined ? Effect.fail(new AccountNotFound({ accountId: id })) : Effect.succeed(found);
      },
      contextFor: (id: string) =>
        id === "broken"
          ? Effect.fail(new AccountInvalid({ reason: "removed" }))
          : Effect.succeed({ id, kind: all.find((a) => a.id === id)?.kind ?? "claude", configDir: all.find((a) => a.id === id)?.configDir ?? null }),
    } as unknown as AccountServiceShape;
    const codex = {
      list: async (a: { readonly id: string }) => {
        calls.codexListed.push(a.id);
        return codexThreads(root, dir);
      },
      read: async (_a: unknown, threadId: string) => {
        calls.codexRead.push(threadId);
        return codexHistory;
      },
    };
    const svc = yield* makeOutsideSessions({ reader: fakeReader(root, calls, sessions), codex, now: () => NOW }).pipe(
      Effect.provide(Layer.mergeAll(Layer.succeed(ChatService, ChatService.of(chat)), Layer.succeed(AccountService, AccountService.of(accounts)))),
    );
    return yield* body(svc, { projectId: project.id, root, calls });
  });
  return Effect.runPromise(program.pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie) as Effect.Effect<A>);
};

test("lists every account's terminal sessions, newest first; linked, worktree and unsafe ids left out; cached", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const list = yield* svc.list(projectId);
      expect(list).toEqual([
        { sessionId: LIVE, accountId: "work", title: "Renamed", branch: null, lastModified: NOW - 30_000, live: true, elsewhere: null },
        { sessionId: IDLE, accountId: "claude-default", title: "Deploy ghp_…", branch: "main", lastModified: NOW - 10 * 60_000, live: false, elsewhere: null },
        { sessionId: SIBLING, accountId: "claude-default", title: "feature work", branch: "feat", lastModified: NOW - 20 * 60_000, live: false, elsewhere: "../repo-feat" },
        { sessionId: LONG, accountId: "claude-default", title: "long", lastModified: NOW - 30 * 60_000, branch: null, live: false, elsewhere: null },
      ]);
      yield* svc.list(projectId);
      // The broken account is never read: only accounts a chat can be made on are listed.
      expect(calls.listed).toEqual([null, "/cfg/work"]);
    }),
  ));

test("the preview is masked and counts what it masked", () =>
  run((svc, { projectId }) =>
    Effect.gen(function* () {
      const p = yield* svc.preview(projectId, "claude-default", IDLE);
      expect(p.masked).toBe(1);
      expect(p.live).toBe(false);
      expect(p.truncated).toBe(false);
      expect(JSON.stringify(p.events)).not.toContain(KEY);
      expect(p.events.map((e) => e.body.type)).toEqual(["user-message", "turn-started", "text-delta", "turn-completed"]);
      expect(p.events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
      const missing = yield* Effect.flip(svc.preview(projectId, "claude-default", LIVE));
      expect(missing._tag).toBe("NotFound");
      const badAccount = yield* Effect.flip(svc.preview(projectId, "nobody", IDLE));
      expect(badAccount._tag).toBe("NotFound");
    }),
  ));

test("an idle session is continued in place: the chat resumes it, history imported once", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const r = yield* svc.importSession(projectId, "claude-default", IDLE);
      expect(r.forked).toBe(false);
      expect(calls.forked).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      const [thread] = yield* sql<{ readonly s: string; readonly o: string; readonly origin: string; readonly title: string }>`
        SELECT agent_session_id AS s, origin_session_id AS o, origin, title FROM threads WHERE id = ${r.threadId}`;
      expect(thread).toEqual({ s: IDLE, o: IDLE, origin: "terminal", title: "Deploy ghp_…" });
      const rows = yield* sql<{ readonly type: string; readonly imported: number; readonly body: string }>`
        SELECT type, imported, body FROM messages WHERE thread_id = ${r.threadId} ORDER BY seq`;
      expect(rows.map((m) => m.type)).toEqual(["user-message", "turn-started", "text-delta", "turn-completed"]);
      expect(rows.every((m) => m.imported === 1)).toBe(true);
      expect(rows.map((m) => m.body).join()).not.toContain(KEY);
      const row = yield* Threads.get(r.threadId);
      expect(row._tag === "Some" && row.value.origin).toBe("terminal");
      // The workspace's thread carries it too (the sidebar glyph and header chip read it there).
      expect(row._tag === "Some" && toThread(row.value, "idle", true).origin).toBe("terminal");
      // Idempotent, and gone from the list.
      expect(yield* svc.importSession(projectId, "claude-default", IDLE)).toEqual({ threadId: r.threadId, forked: false });
      expect((yield* svc.list(projectId)).map((s) => s.sessionId)).toEqual([LIVE, SIBLING, LONG]);
    }),
  ));

test("a live session is forked: the chat resumes the copy and says so", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const r = yield* svc.importSession(projectId, "work", LIVE);
      expect(r.forked).toBe(true);
      expect(calls.forked).toEqual([LIVE]);
      const sql = yield* SqlClient.SqlClient;
      const [thread] = yield* sql<{ readonly s: string; readonly o: string }>`
        SELECT agent_session_id AS s, origin_session_id AS o FROM threads WHERE id = ${r.threadId}`;
      expect(thread).toEqual({ s: "fork-of-22222222", o: LIVE });
      const bodies = yield* sql<{ readonly body: string }>`SELECT body FROM messages WHERE thread_id = ${r.threadId} ORDER BY seq`;
      const types = bodies.map((b) => JSON.parse(b.body) as { type: string; text?: string });
      expect(types.at(-2)).toEqual({ type: "notice", text: FORKED_NOTICE });
      expect(types.at(-1)).toEqual({ type: "turn-completed" });
    }),
  ));

test("two imports of one session at once make one chat and one fork (serialized per session)", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const [a, b] = yield* Effect.all([svc.importSession(projectId, "work", LIVE), svc.importSession(projectId, "work", LIVE)], {
        concurrency: 2,
      });
      expect(a.threadId).toBe(b.threadId);
      expect(calls.forked).toEqual([LIVE]);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM threads WHERE origin_session_id = ${LIVE}`;
      expect(rows[0]?.n).toBe(1);
    }),
  ));

test("the insert itself refuses a second chat for one outside session: it returns the first", () =>
  run((_svc, { projectId }) =>
    Effect.gen(function* () {
      const base = {
        projectId,
        title: "t",
        agent: "claude" as const,
        model: "default",
        permissionMode: "auto" as const,
        accountId: "claude-default",
        sandbox: "on" as const,
        sessionId: IDLE,
        originSessionId: IDLE,
        turns: [{ turnId: "imported-x", at: "2026-12-06T00:00:00.000Z", bodies: [{ type: "turn-completed" as const }] }],
      };
      const first = yield* Threads.insertImported({ ...base, id: "first" });
      const second = yield* Threads.insertImported({ ...base, id: "second" });
      expect(second.id).toBe(first.id);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM messages WHERE thread_id = 'second'`;
      expect(rows[0]?.n).toBe(0);
    }),
  ));

test("a session from another worktree is refused, never imported into the project root", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(svc.importSession(projectId, "claude-default", SIBLING));
      expect(refused).toMatchObject({ _tag: "OutsideSessionRefused", reason: "elsewhere", where: "../repo-feat", threadId: null });
      expect(calls.tailed).toEqual([]);
      expect(calls.forked).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM threads WHERE origin_session_id = ${SIBLING}`;
      expect(rows[0]?.n).toBe(0);
    }),
  ));

test("a session a chat already holds as its own session is never taken by a second chat", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      // This project's chat on this account: that chat is opened, nothing is read or written.
      expect(yield* svc.importSession(projectId, "claude-default", LINKED)).toEqual({ threadId: "own", forked: false });
      // The same session asked for on another account: refused, never handed another account's chat.
      expect(yield* Effect.flip(svc.importSession(projectId, "work", LINKED))).toMatchObject({ reason: "taken", threadId: null });
      // Another project's chat: refused, its thread is not returned.
      expect(yield* Effect.flip(svc.importSession(projectId, "claude-default", OTHER_PROJECT))).toMatchObject({
        _tag: "OutsideSessionRefused",
        reason: "taken",
        threadId: null,
      });
      // The preview refuses too, naming this project's chat to open.
      expect(yield* Effect.flip(svc.preview(projectId, "claude-default", LINKED))).toMatchObject({ reason: "taken", threadId: "own" });
      expect(yield* Effect.flip(svc.preview(projectId, "claude-default", OTHER_PROJECT))).toMatchObject({ reason: "taken", threadId: null });
      expect(calls.tailed).toEqual([]);
      expect(calls.read).toEqual([]);
      expect(calls.forked).toEqual([]);
    }),
  ));

test("an account a chat cannot be made on is refused before anything is read or forked", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const refused = yield* Effect.flip(svc.importSession(projectId, "broken", ON_BROKEN));
      expect(refused).toMatchObject({ _tag: "NotFound", what: "account" });
      expect(calls.forked).toEqual([]);
      expect(calls.tailed).toEqual([]);
      expect(yield* Effect.flip(svc.importSession(projectId, "nobody", IDLE))).toMatchObject({ _tag: "NotFound", what: "account" });
    }),
  ));

// ~6 s alone (it writes and tails a long transcript in a worker); the merge check runs every file at
// once on a loaded Mac, where it passed 30 s (2026-12-23): it gets its own limit.
const LONG_SESSION_MS = 90_000;

test("a long session keeps only its newest messages, read in the worker, and says so", { timeout: LONG_SESSION_MS }, () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const r = yield* svc.importSession(projectId, "claude-default", LONG);
      expect(calls.tailed).toEqual([LONG]);
      // The import never reads the session from the start.
      expect(calls.read).toEqual([]);
      const sql = yield* SqlClient.SqlClient;
      const bodies = yield* sql<{ readonly body: string }>`SELECT body FROM messages WHERE thread_id = ${r.threadId} ORDER BY seq LIMIT 1`;
      expect(JSON.parse(bodies[0]?.body ?? "{}")).toEqual({ type: "notice", text: TRUNCATED_NOTICE });
      const users = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM messages WHERE thread_id = ${r.threadId} AND type = 'user-message'`;
      expect(users[0]?.n).toBe(IMPORT_MESSAGES_MAX / 2);
    }),
  ));

test("elsewhereOf: the root (through symlinks) and a session without a cwd are here; a sibling worktree is not", () => {
  const dir = mkdtempSync(join(tmpdir(), "outside-where-"));
  dirs.push(dir);
  mkdirSync(join(dir, "repo"));
  mkdirSync(join(dir, "repo-feat"));
  // The server stores a project's real path; a transcript may name the same folder through a
  // symlink (macOS's tmpdir: /var → /private/var). Both are the root.
  const root = realpathSync(join(dir, "repo"));
  expect(elsewhereOf(root, join(dir, "repo"))).toBeNull();
  expect(elsewhereOf(root, root)).toBeNull();
  expect(elsewhereOf(root, undefined)).toBeNull();
  expect(elsewhereOf(root, join(dir, "repo-feat"))).toBe("../repo-feat");
  expect(elsewhereOf(root, join(root, "packages", "web"))).toBe("packages/web");
});

test("Codex: its own listing, filtered to the project (root and folders under it), held threads and card worktrees left out", () =>
  run((svc, { projectId, calls }) =>
    Effect.gen(function* () {
      const listed = yield* svc.codexIndexList(projectId);
      expect(listed.map((s) => s.sessionId).sort()).toEqual([CX_IDLE, CX_SUB, CX_LIVE].sort());
      const idle = listed.find((s) => s.sessionId === CX_IDLE)!;
      expect(idle).toMatchObject({ accountId: "codex-default", lastModified: NOW - 60 * 60_000 });
      expect(idle.title).toBe("Fix login ghp_…");
      // Only the Codex account is asked; the Claude accounts never go to Codex.
      expect(calls.codexListed).toEqual(["codex-default"]);
      expect(yield* svc.codexIndexTurns(projectId, "codex-default", CX_IDLE)).toEqual(codexHistory);
    }),
  ));

test("Codex: nested projects never list one thread twice: it belongs to the deepest root it ran under", () =>
  run((svc, { projectId, root }) =>
    Effect.gen(function* () {
      const web = yield* Projects.insertOrGet({ name: "web", path: join(root, "web") });
      expect((yield* svc.codexIndexList(projectId)).map((s) => s.sessionId)).not.toContain(CX_SUB);
      expect((yield* svc.codexIndexList(web.id)).map((s) => s.sessionId)).toEqual([CX_SUB]);
    }),
  ));

test("Codex: the preview is the thread's text as chat events, masked", () =>
  run((svc, { projectId }) =>
    Effect.gen(function* () {
      const p = yield* svc.preview(projectId, "codex-default", CX_IDLE, "codex");
      expect(p.events.map((e) => e.body.type)).toEqual(["user-message", "turn-started", "text-delta", "text-delta", "turn-completed"]);
      expect(p.events[1]?.body).toMatchObject({ type: "turn-started", agent: "codex" });
      expect(p.masked).toBe(1);
      expect(JSON.stringify(p.events)).not.toContain(KEY);
      expect(p.live).toBe(false);
      // A Codex thread of another folder is not this project's.
      expect((yield* Effect.flip(svc.preview(projectId, "codex-default", CX_OUTSIDE, "codex")))._tag).toBe("NotFound");
      // A Claude account cannot read Codex threads.
      expect((yield* Effect.flip(svc.preview(projectId, "claude-default", CX_IDLE, "codex")))._tag).toBe("NotFound");
    }),
  ));

test("Codex: Continue makes a Codex chat resuming the thread; a live, a subfolder or a held thread is refused", () =>
  run((svc, { projectId }) =>
    Effect.gen(function* () {
      const r = yield* svc.importSession(projectId, "codex-default", CX_IDLE, "codex");
      expect(r.forked).toBe(false);
      const thread = yield* Threads.get(r.threadId);
      expect(thread._tag).toBe("Some");
      if (thread._tag === "Some") {
        expect(thread.value.agent).toBe("codex");
        expect(thread.value.accountId).toBe("codex-default");
      }
      const sql = yield* SqlClient.SqlClient;
      const row = yield* sql<{ s: string; o: string }>`SELECT agent_session_id AS s, origin_session_id AS o FROM threads WHERE id = ${r.threadId}`;
      expect(row[0]).toEqual({ s: CX_IDLE, o: CX_IDLE });
      // Again: the same chat (never a second writer).
      expect((yield* svc.importSession(projectId, "codex-default", CX_IDLE, "codex")).threadId).toBe(r.threadId);
      const live = yield* Effect.flip(svc.importSession(projectId, "codex-default", CX_LIVE, "codex"));
      expect(live).toMatchObject({ _tag: "OutsideSessionRefused", reason: "live" });
      const sub = yield* Effect.flip(svc.importSession(projectId, "codex-default", CX_SUB, "codex"));
      expect(sub).toMatchObject({ _tag: "OutsideSessionRefused", reason: "elsewhere", where: "web" });
      const held = yield* Effect.flip(svc.importSession(projectId, "codex-default", CX_HELD, "codex"));
      // Held by a chat of another account: refused, and that chat is not handed back.
      expect(held).toMatchObject({ _tag: "OutsideSessionRefused", reason: "taken", threadId: null });
    }),
  ));
