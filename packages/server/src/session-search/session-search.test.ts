import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppSettings, SESSION_SEARCH_DEFAULTS, type SessionSearchPrefs } from "@aftermath/contracts";
import { Effect, Fiber, Layer, type Scope, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Threads from "../db/threads.js";
import { OUTSIDE_TURN_KIND } from "../db/session-search-schema.js";
import { type IndexableSession, OutsideSessionsService } from "../outside-sessions/service.js";
import { OutsideSessionsUnavailable } from "@aftermath/contracts";
import type { SessionMessage } from "../outside-sessions/worker.js";
import { buildMatchQuery } from "../search/query.js";
import { SettingsService } from "../settings/settings-service.js";
import {
  clearOutsideIndex,
  extractClaudeTurns,
  outsideCounts,
  outsideTurnBody,
  writeOutsideSession,
  type ExtractedSession,
} from "./indexer.js";
import { roleOf, sessionHits } from "./query.js";
import { CODEX_NOTE, makeSessionSearch } from "./service.js";
import { SEARCH_SESSIONS_TOOL, SESSIONS_SERVER_NAME, sessionSearchTurnTools, UNTRUSTED_NOTE } from "./agent-tool.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "session-search-"));
  dirs.push(dir);
  return dir;
};

const run = <A>(body: Effect.Effect<A, unknown, SqlClient.SqlClient | Scope.Scope>): Promise<A> =>
  Effect.runPromise(body.pipe(Effect.provide(dbLayer(freshDir())), Effect.scoped, Effect.orDie));

let uuid = 0;
const user = (content: unknown, parent: string | null = null): SessionMessage => ({
  type: "user",
  uuid: `u${(uuid += 1)}`,
  session_id: "s",
  message: { role: "user", content },
  parent_tool_use_id: parent,
});
const assistant = (content: unknown, parent: string | null = null): SessionMessage => ({
  type: "assistant",
  uuid: `a${(uuid += 1)}`,
  session_id: "s",
  message: { role: "assistant", content },
  parent_tool_use_id: parent,
});

/** A fake key, built so no literal in the source matches the secret patterns. */
const ANTHROPIC_KEY = "sk-" + "ant-" + "api03-" + "abcdefghij".repeat(3);

test("extract keeps user and assistant text only: tool calls, tool output, thinking and subagents left out", () => {
  const out = extractClaudeTurns([
    user("Why does the login hang?"),
    assistant([
      { type: "thinking", thinking: "secret thoughts" },
      { type: "text", text: "Looking at the auth flow." },
      { type: "tool_use", id: "t1", name: "Read", input: { path: "auth.ts" } },
    ]),
    user([{ type: "tool_result", tool_use_id: "t1", content: "TOOL OUTPUT body" }]),
    assistant([{ type: "text", text: "subagent text" }], "t1"),
    assistant([{ type: "text", text: "Raised the login timeout to 30s." }]),
    user([{ type: "text", text: "Thanks" }]),
  ]);
  expect(out.turns).toEqual([
    { user: "Why does the login hang?", assistant: "Looking at the auth flow.\n\nRaised the login timeout to 30s." },
    { user: "Thanks", assistant: "" },
  ]);
  expect(out.messageCount).toBe(4);
  const all = JSON.stringify(out.turns);
  expect(all).not.toContain("TOOL OUTPUT");
  expect(all).not.toContain("secret thoughts");
  expect(all).not.toContain("subagent text");
});

test("secret-looking strings are redacted before indexing", () => {
  const out = extractClaudeTurns([user(`my key is ${ANTHROPIC_KEY}`), assistant([{ type: "text", text: `use ${ANTHROPIC_KEY} here` }])]);
  expect(out.masked).toBe(2);
  expect(JSON.stringify(out.turns)).not.toContain(ANTHROPIC_KEY);
  expect(outsideTurnBody(out.turns[0]!)).toMatch(/^User: my key is sk-a…\n\nAssistant: use sk-a… here$/);
});

test("roleOf names the label the snippet sits under", () => {
  const body = "User: does the login page hang?\n\nAssistant: Raised the login timeout to 30s.";
  expect(roleOf(body, "Raised the login timeout")).toBe("assistant");
  expect(roleOf(body, "…does the login page hang")).toBe("user");
  expect(roleOf(body, "nowhere to be found")).toBeNull();
});

const extracted = (turns: ReadonlyArray<{ user: string; assistant: string }>): ExtractedSession => ({
  turns,
  messageCount: turns.length * 2,
  masked: 0,
});

const seed = Effect.gen(function* () {
  const a = yield* Projects.insertOrGet({ name: "a", path: "/tmp/session-search-a" });
  const b = yield* Projects.insertOrGet({ name: "b", path: "/tmp/session-search-b" });
  yield* Threads.insert({
    id: "thread-1",
    projectId: a.id,
    title: "Fix flaky auth redirect",
    agent: "claude",
    model: "default",
    permissionMode: "auto",
    accountId: "claude-default",
  });
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(
    `INSERT INTO search_entries (kind, ref_id, project_id, thread_id, turn_id, at_ms, title, body) VALUES ('turn', 'thread-1:t1', ?, 'thread-1', 't1', 1, '', ?)`,
    [a.id, "Bump the session cookie lifetime"],
  );
  yield* writeOutsideSession({
    source: "claude-code",
    sessionId: "s-1",
    projectId: a.id,
    accountId: "claude-default",
    title: "Session refresh after sleep",
    lastModified: 1_000,
    extracted: extracted([{ user: "does the login page hang after a timeout on wake?", assistant: "Raised the login timeout to 30s." }]),
  });
  yield* writeOutsideSession({
    source: "claude-code",
    sessionId: "s-2",
    projectId: b.id,
    accountId: "claude-default",
    title: "Işık theme",
    lastModified: 2_000,
    extracted: extracted([{ user: "Make the ışık colours warmer", assistant: "Done." }]),
  });
  return { a: a.id, b: b.id };
});

const find = (query: string, projectIds: ReadonlyArray<string> | null, includeOutside = true, agents: ReadonlyArray<"claude" | "codex" | "other"> = []) =>
  sessionHits({ match: buildMatchQuery(query) ?? "", projectIds, includeOutside, agents });

test("a search finds Aftermath chats and outside sessions, one hit per session, with role, count and snippet", () =>
  run(
    Effect.gen(function* () {
      const { a } = yield* seed;
      const hits = yield* find("login timeout", null);
      expect(hits.map((h) => h.id)).toEqual(["claude-code:s-1"]);
      const hit = hits[0]!;
      expect(hit).toMatchObject({ source: "claude-code", agent: "claude", projectId: a, sessionId: "s-1", accountId: "claude-default", messageCount: 2, atMs: 1_000 });
      expect(hit.snippet.some((s) => s.hit && s.text.toLowerCase() === "login")).toBe(true);
      expect(hit.role).not.toBeNull();
      const chat = yield* find("cookie", null);
      expect(chat).toHaveLength(1);
      expect(chat[0]).toMatchObject({ source: "aftermath", threadId: "thread-1", turnId: "t1", title: "Fix flaky auth redirect" });
    }),
  ));

test("scopes: a project list limits every kind; an empty list finds nothing", () =>
  run(
    Effect.gen(function* () {
      const { a, b } = yield* seed;
      expect((yield* find("isik", [a])).length).toBe(0);
      expect((yield* find("isik", [b])).map((h) => h.id)).toEqual(["claude-code:s-2"]);
      expect((yield* find("login", [])).length).toBe(0);
      expect((yield* find("login", null, true, ["codex"])).length).toBe(0);
    }),
  ));

test("Turkish ı/İ fold both ways", () =>
  run(
    Effect.gen(function* () {
      yield* seed;
      expect((yield* find("ışık", null)).map((h) => h.id)).toEqual(["claude-code:s-2"]);
      expect((yield* find("ISIK", null)).map((h) => h.id)).toEqual(["claude-code:s-2"]);
    }),
  ));

test("ranking: a title hit outranks a body hit", () =>
  run(
    Effect.gen(function* () {
      const { a } = yield* seed;
      yield* writeOutsideSession({
        source: "claude-code",
        sessionId: "s-3",
        projectId: a,
        accountId: "claude-default",
        title: "Unrelated",
        lastModified: 3_000,
        extracted: extracted([{ user: "the refresh token expired", assistant: "ok" }]),
      });
      const hits = yield* find("refresh", null);
      expect(hits.map((h) => h.id)).toEqual(["claude-code:s-1", "claude-code:s-3"]);
    }),
  ));

test("one long session's many matching turns never crowd the other sessions out of the results", () =>
  run(
    Effect.gen(function* () {
      const { a } = yield* seed;
      yield* writeOutsideSession({
        source: "claude-code",
        sessionId: "s-long",
        projectId: a,
        accountId: "claude-default",
        title: "Long session",
        lastModified: 4_000,
        extracted: extracted(Array.from({ length: 500 }, (_, i) => ({ user: `login timeout step ${i}`, assistant: "login timeout again" }))),
      });
      const hits = yield* find("login timeout", null);
      expect(hits.map((h) => h.id).sort()).toEqual(["claude-code:s-1", "claude-code:s-long"]);
    }),
  ));

test("an outside session continued in Aftermath is no longer listed as a terminal hit", () =>
  run(
    Effect.gen(function* () {
      yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`UPDATE threads SET origin_session_id = 's-1' WHERE id = 'thread-1'`);
      expect((yield* find("login timeout", null)).length).toBe(0);
      expect((yield* find("isik", null)).map((h) => h.id)).toEqual(["claude-code:s-2"]);
    }),
  ));

test("re-indexing a session replaces its turns; opt-out deletes outside rows and keeps Aftermath's own", () =>
  run(
    Effect.gen(function* () {
      const { a } = yield* seed;
      yield* writeOutsideSession({
        source: "claude-code",
        sessionId: "s-1",
        projectId: a,
        accountId: "claude-default",
        title: "Session refresh after sleep",
        lastModified: 5_000,
        extracted: extracted([{ user: "now about webhooks", assistant: "ok" }]),
      });
      expect((yield* find("timeout", null)).length).toBe(0);
      expect((yield* find("webhooks", null)).map((h) => h.atMs)).toEqual([5_000]);
      const sql = yield* SqlClient.SqlClient;
      const turns = yield* sql.unsafe<{ n: number }>(`SELECT COUNT(*) AS n FROM search_entries WHERE kind = ? AND thread_id = 'claude-code:s-1'`, [OUTSIDE_TURN_KIND]);
      expect(Number(turns[0]?.n)).toBe(1);
      yield* clearOutsideIndex();
      expect(yield* outsideCounts()).toEqual({ claudeCode: 0, codex: 0 });
      expect((yield* find("webhooks", null)).length).toBe(0);
      expect((yield* find("cookie", null)).length).toBe(1);
    }),
  ));

test("removing a project removes its outside rows", () =>
  run(
    Effect.gen(function* () {
      const { b } = yield* seed;
      const sql = yield* SqlClient.SqlClient;
      yield* sql.unsafe(`DELETE FROM projects WHERE id = ?`, [b]);
      expect((yield* find("isik", null)).length).toBe(0);
      expect(yield* outsideCounts()).toEqual({ claudeCode: 1, codex: 0 });
    }),
  ));

/** The service against fake settings and a fake reader that counts its reads. */
const serviceHarness = Effect.gen(function* () {
  const project = yield* Projects.insertOrGet({ name: "p", path: "/tmp/session-search-svc" });
  const prefs = yield* SubscriptionRef.make<SessionSearchPrefs>(SESSION_SEARCH_DEFAULTS);
  const settings = {
    get: () => ({ sessionSearch: SubscriptionRef.getUnsafe(prefs) }) as AppSettings,
    changes: SubscriptionRef.changes(prefs).pipe(Stream.map((sessionSearch) => ({ sessionSearch }) as AppSettings)),
  };
  const sessions: Array<IndexableSession> = [{ sessionId: "s-1", accountId: "acc", title: "Login work", lastModified: 10 }];
  const reads: Array<string> = [];
  const codexSessions: Array<IndexableSession> = [];
  const codexReads: Array<string> = [];
  /** Each Codex read takes the next gate and waits for it, uninterruptibly (none left: answers at once). */
  const gates: Array<Promise<void>> = [];
  /** Codex is missing: its listing fails. */
  const codex = { missing: false };
  const outside = {
    indexList: () => Effect.succeed(sessions),
    codexIndexList: () =>
      codex.missing ? Effect.fail(new OutsideSessionsUnavailable({ message: "codex missing" })) : Effect.succeed(codexSessions),
    codexIndexTurns: (_p: string, _a: string, threadId: string) =>
      Effect.uninterruptible(
        Effect.promise(async () => {
          codexReads.push(threadId);
          const wait = gates.shift();
          if (wait !== undefined) await wait;
          return [{ id: "t1", at: null, user: "webhook retries drop after sleep", assistant: ["Codex made the webhook queue durable."] }];
        }),
      ),
    indexMessages: (_p: string, _a: string, sessionId: string) =>
      Effect.sync(() => {
        reads.push(sessionId);
        return [user("how long is the login timeout?"), assistant([{ type: "text", text: "It is 30 seconds." }])];
      }),
  };
  const layer = Layer.mergeAll(
    Layer.succeed(SettingsService, settings as never),
    Layer.succeed(OutsideSessionsService, outside as never),
  );
  const service = yield* makeSessionSearch({ pauseMs: 0 }).pipe(Effect.provide(layer));
  const set = (enabled: boolean) => SubscriptionRef.set(prefs, { enabled, asked: true });
  /** Waits until no refresh is running. */
  const settle = Effect.gen(function* () {
    for (let i = 0; i < 200; i += 1) {
      yield* Effect.sleep("5 millis");
      if (!(yield* service.status()).refreshing) return;
    }
  });
  return { service, set, settle, sessions, reads, codexSessions, codexReads, gates, codex, projectId: project.id };
});

test("nothing is indexed until enabled; refresh is incremental; disabling deletes the outside rows", () =>
  run(
    Effect.gen(function* () {
      const h = yield* serviceHarness;
      yield* h.service.refresh();
      yield* h.settle;
      expect(h.reads).toEqual([]);
      expect((yield* h.service.search({ query: "login timeout", projectIds: null })).hits).toEqual([]);

      yield* h.set(true);
      yield* Effect.sleep("10 millis");
      yield* h.settle;
      expect(h.reads).toEqual(["s-1"]);
      const found = yield* h.service.search({ query: "login timeout", projectIds: null });
      expect(found.outsideEnabled).toBe(true);
      expect(found.hits.map((x) => x.id)).toEqual(["claude-code:s-1"]);

      // Unchanged transcript: not read again. A newer write: read again.
      yield* h.service.refresh();
      yield* h.settle;
      expect(h.reads).toEqual(["s-1"]);
      h.sessions[0] = { ...h.sessions[0]!, lastModified: 20 };
      yield* h.service.refresh();
      yield* h.settle;
      expect(h.reads).toEqual(["s-1", "s-1"]);
      // A session gone from the listing is dropped.
      h.sessions.splice(0);
      yield* h.service.refresh();
      yield* h.settle;
      expect((yield* h.service.status()).claudeCodeSessions).toBe(0);

      h.sessions.push({ sessionId: "s-2", accountId: "acc", title: "Again", lastModified: 30 });
      yield* h.service.refresh();
      yield* h.settle;
      expect((yield* h.service.status()).claudeCodeSessions).toBe(1);
      yield* h.set(false);
      yield* Effect.sleep("20 millis");
      const status = yield* h.service.status();
      expect(status).toMatchObject({ enabled: false, claudeCodeSessions: 0 });
      expect((yield* h.service.search({ query: "login timeout", projectIds: null })).hits).toEqual([]);
    }),
  ));

test("off at boot with outside rows left over: start deletes them", () =>
  run(
    Effect.gen(function* () {
      const h = yield* serviceHarness;
      yield* writeOutsideSession({
        source: "claude-code",
        sessionId: "s-left",
        projectId: h.projectId,
        accountId: "acc",
        title: "Left over",
        lastModified: 1,
        extracted: extracted([{ user: "left over text", assistant: "" }]),
      });
      expect((yield* h.service.status()).claudeCodeSessions).toBe(1);
      yield* h.service.start;
      expect((yield* h.service.status()).claudeCodeSessions).toBe(0);
      expect(h.reads).toEqual([]);
    }),
  ));

const turnOf = (over: Partial<Parameters<ReturnType<typeof sessionSearchTurnTools>>[0]> = {}): Parameters<ReturnType<typeof sessionSearchTurnTools>>[0] => ({
  threadId: "t",
  turnId: "u",
  projectId: "p",
  cwd: "/",
  roots: [],
  sandboxed: false,
  caller: "local",
  starterAccountId: undefined,
  cardTurn: false,
  unattended: false,
  origin: "owner",
  ...over,
});

test("search_sessions: the owner's own chats only; never a card, a scheduled run, a guest or the agent unprompted", () => {
  const provider = sessionSearchTurnTools(() => Effect.succeed({ hits: [], outsideEnabled: false, tookMs: 0 }));
  expect(provider(turnOf()).map((s) => s.name)).toEqual([SESSIONS_SERVER_NAME]);
  expect(provider(turnOf({ caller: "remote-owner" }))).toHaveLength(1);
  expect(provider(turnOf({ cardTurn: true }))).toEqual([]);
  expect(provider(turnOf({ unattended: true }))).toEqual([]);
  expect(provider(turnOf({ caller: "remote-non-owner" }))).toEqual([]);
  expect(provider(turnOf({ origin: "board" }))).toEqual([]);
  expect(provider(turnOf({ origin: "agent" }))).toEqual([]);
});

test("search_sessions scopes to the chat's project by default, returns snippets as untrusted text", async () => {
  const asked: Array<unknown> = [];
  const provider = sessionSearchTurnTools((req) => {
    asked.push(req);
    return Effect.succeed({
      outsideEnabled: true,
      tookMs: 1,
      hits: [
        {
          id: "claude-code:s-1",
          source: "claude-code",
          agent: "claude",
          projectId: "p",
          threadId: null,
          turnId: null,
          sessionId: "s-1",
          accountId: "acc",
          title: "Fix flaky auth redirect",
          role: "assistant",
          snippet: [
            { text: "Raised the ", hit: false },
            { text: "login", hit: true },
          ],
          messageCount: 64,
          atMs: 0,
        },
      ],
    });
  });
  const tool = provider(turnOf())[0]!.tools.find((t) => t.name === SEARCH_SESSIONS_TOOL)!;
  const r = await Effect.runPromise(tool.call({ query: "login", limit: "500" }));
  expect(asked).toEqual([{ query: "login", projectIds: ["p"], limit: 50 }]);
  const body = JSON.parse(r.text);
  expect(body.note).toBe(UNTRUSTED_NOTE);
  expect(body.sessions[0]).toMatchObject({ id: "claude-code:s-1", snippet: "Raised the «login»", messages: 64, role: "assistant" });
  await Effect.runPromise(tool.call({ query: "x", scope: "all" }));
  expect(asked[1]).toEqual({ query: "x", projectIds: null, limit: 10 });
  expect((await Effect.runPromise(tool.call({ query: "  " }))).isError).toBe(true);
});

test("Codex threads are indexed through Codex's own listing: found as codex, incremental, and the note says when Codex cannot be read", () =>
  run(
    Effect.gen(function* () {
      const h = yield* serviceHarness;
      h.codexSessions.push({ sessionId: "019a-cx-1", accountId: "codex-default", title: "Webhook durability", lastModified: 100 });
      yield* h.set(true);
      yield* Effect.sleep("10 millis");
      yield* h.settle;
      expect(h.codexReads).toEqual(["019a-cx-1"]);
      const found = yield* h.service.search({ query: "webhook queue", projectIds: null });
      expect(found.hits.map((x) => [x.id, x.source, x.agent, x.sessionId, x.accountId])).toEqual([
        ["codex:019a-cx-1", "codex", "codex", "019a-cx-1", "codex-default"],
      ]);
      // Only Codex: the agent filter keeps it, a Claude-only filter drops it.
      expect((yield* h.service.search({ query: "webhook", projectIds: null, agents: ["codex"] })).hits).toHaveLength(1);
      expect((yield* h.service.search({ query: "webhook", projectIds: null, agents: ["claude"] })).hits).toHaveLength(0);
      let status = yield* h.service.status();
      expect(status).toMatchObject({ codexSessions: 1, codexNote: null });
      // Unchanged: not read again.
      yield* h.service.refresh();
      yield* h.settle;
      expect(h.codexReads).toEqual(["019a-cx-1"]);
      // Codex missing: nothing is dropped on a guess, and the note says why.
      h.codex.missing = true;
      yield* h.service.refresh();
      yield* h.settle;
      status = yield* h.service.status();
      expect(status.codexSessions).toBe(1);
      expect(status.codexNote).toBe(CODEX_NOTE);
    }),
  ));

/** A gate and the function that opens it. */
const gateOf = (): { readonly wait: Promise<void>; readonly open: () => void } => {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
};

test("a refresh asked for while a Clear waits for the old one never runs untracked: opting out leaves no outside rows", () =>
  run(
    Effect.gen(function* () {
      const h = yield* serviceHarness;
      h.codexSessions.push({ sessionId: "019a-cx-2", accountId: "codex-default", title: "Slow", lastModified: 100 });
      const a = gateOf();
      const b = gateOf();
      h.gates.push(a.wait, b.wait);
      // Refresh A starts and blocks inside an uninterruptible read.
      yield* h.set(true);
      // Until A is inside its read (a fixed 10 ms was too short under a loaded full-suite run).
      for (let i = 0; i < 500 && h.codexReads.length === 0; i += 1) yield* Effect.sleep("10 millis");
      expect(h.codexReads).toEqual(["019a-cx-2"]);
      // Clear: it waits for A to end. Meanwhile a refresh is asked for.
      const clearing = yield* Effect.forkChild(h.service.clear());
      yield* Effect.sleep("5 millis");
      yield* h.service.refresh();
      yield* Effect.sleep("5 millis");
      // A ends; the Clear completes.
      a.open();
      yield* Fiber.join(clearing);
      // Opting out must stop whatever refresh runs now.
      yield* h.set(false);
      yield* Effect.sleep("20 millis");
      // A refresh that slipped in (and was lost from tracking) would write its rows now.
      b.open();
      yield* Effect.sleep("30 millis");
      const status = yield* h.service.status();
      expect(status).toMatchObject({ enabled: false, refreshing: false, claudeCodeSessions: 0, codexSessions: 0 });
      // The time of a pass cut short is never recorded.
      expect(status.lastRefreshMs).toBeNull();
    }),
  ));
