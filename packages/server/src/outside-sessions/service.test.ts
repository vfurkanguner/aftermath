import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Account } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { AccountService, type AccountServiceShape } from "../accounts/account-service.js";
import { ChatService, type ChatServiceShape, toThread } from "../chat/chat-service.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { FORKED_NOTICE, makeOutsideSessions } from "./service.js";
import type { ReaderAccount, SessionInfo, SessionMessage, SessionReader } from "./worker.js";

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

const account = (id: string, configDir: string | null): Account =>
  ({ id, kind: "claude", name: id, configDir }) as unknown as Account;

interface Calls {
  readonly listed: Array<string | null>;
  readonly forked: string[];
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
  messages: async (_a, _dir, id, limit) => (limit > 0 ? messagesFor(id).slice(0, limit) : messagesFor(id)),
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
  const calls: Calls = { listed: [], forked: [] };
  const program = Effect.gen(function* () {
    const project = yield* Projects.insertOrGet({ name: "repo", path: root });
    const db = yield* Effect.context<SqlClient.SqlClient>();
    // An Aftermath chat already holding LINKED.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
      VALUES ('own', ${project.id}, 'own', 'claude', 'default', 'auto', ${LINKED}, '2026-01-01', '2026-01-01')`;
    const sessions: Record<string, SessionInfo[]> = {
      default: [
        { sessionId: IDLE, summary: `Deploy ${KEY}`, lastModified: NOW - 10 * 60_000, gitBranch: "main", cwd: root },
        { sessionId: LINKED, summary: "mine", lastModified: NOW - 60_000, cwd: root },
        { sessionId: IN_WORKTREE, summary: "card", lastModified: NOW - 60_000, cwd: join(root, ".aftermath", "worktrees", "card-x") },
        { sessionId: "../../etc", summary: "bad id", lastModified: NOW, cwd: root },
      ],
      "/cfg/work": [{ sessionId: LIVE, summary: "Live one", customTitle: "Renamed", lastModified: NOW - 30_000, cwd: root }],
    };
    const chat = {
      importThread: (p: Parameters<ChatServiceShape["importThread"]>[0]) =>
        Threads.insertImported({
          id: `t-${p.originSessionId.slice(0, 4)}`,
          projectId: p.projectId,
          title: p.title,
          agent: "claude",
          model: "default",
          permissionMode: "auto",
          accountId: p.accountId,
          sandbox: "on",
          sessionId: p.sessionId,
          originSessionId: p.originSessionId,
          turns: p.turns,
        }).pipe(Effect.provideContext(db), Effect.map((row) => ({ ...row, status: "idle" as const }))),
    } as unknown as ChatServiceShape;
    const accounts = {
      list: () => Effect.succeed([account("claude-default", null), account("work", "/cfg/work")]),
    } as unknown as AccountServiceShape;
    const svc = yield* makeOutsideSessions({ reader: fakeReader(root, calls, sessions), now: () => NOW }).pipe(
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
        { sessionId: LIVE, accountId: "work", title: "Renamed", branch: null, lastModified: NOW - 30_000, live: true },
        { sessionId: IDLE, accountId: "claude-default", title: "Deploy ghp_…", branch: "main", lastModified: NOW - 10 * 60_000, live: false },
      ]);
      yield* svc.list(projectId);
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
      expect((yield* svc.list(projectId)).map((s) => s.sessionId)).toEqual([LIVE]);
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
