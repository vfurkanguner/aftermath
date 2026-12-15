import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MODEL_ID, IMPORT_MAX, type ImportedTicket } from "@aftermath/contracts";
import { Effect, Layer, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { AccountService } from "../accounts/account-service.js";
import { AgentRegistry } from "../agents/registry.js";
import { ChatService } from "../chat/chat-service.js";
import { ThreadHub } from "../chat/hub.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import { migrations } from "../db/migrations.js";
import * as Projects from "../db/projects.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { BoardService, boardServiceLayer } from "./board-service.js";
import { KanbanEngine } from "./engine.js";
import { IMPORT_UPDATE_SKIP, importOne, importTickets, prepareTicket, TICKET_ARGS_COPY, ticketArgs, updateRules } from "./ticket-import.js";

/*
 * Ticket import (2026-12-14): one core for the CSV import and the agents' board tools. One card
 * per (project, source, key); a re-import updates a card still in Backlog or To do and leaves one
 * further along alone; descriptions are stored as plain text.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const stub = <T>(overrides: Record<string, unknown> = {}): T =>
  new Proxy(overrides, {
    get: (target, key) => {
      if (key in target) return target[key as string];
      if (key === "then") return undefined;
      return () => Effect.void;
    },
  }) as T;

const engineStub = stub<KanbanEngine["Service"]>({
  withProject: (_: string, effect: Effect.Effect<unknown>) => effect,
  liveRunOf: () => undefined,
  waitingForOf: () => undefined,
  todoWaitingOf: () => null,
  retryAtOf: () => null,
  mainRedSlotOf: () => null,
  missingOf: () => undefined,
  unsavedEndOf: () => undefined,
  gitOf: () => undefined,
  mergeHooks: () => null,
  autoPullOf: () => Effect.succeed(false),
  agentSettings: () => ({ autoRounds: 3, agentRunDepth: 3, agentsManageCards: true }),
  maxRunning: () => 3,
  usedSlots: () => 0,
  testRunsRunning: () => 0,
  wholeSuiteRunning: () => 0,
  agedPriorityOf: () => null,
});

const withBoard = <A>(body: (board: BoardService["Service"], projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
  const dir = mkdtempSync(join(tmpdir(), "ticket-import-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  const deps = Layer.mergeAll(
    Layer.succeed(KanbanEngine, engineStub),
    Layer.succeed(ChatService, stub<ChatService["Service"]>()),
    Layer.succeed(ThreadHub, stub<ThreadHub["Service"]>()),
    Layer.succeed(
      AgentRegistry,
      stub<AgentRegistry["Service"]>({
        list: () => [{ id: "claude" }],
        get: () => ({ info: { label: "Claude", models: [{ id: DEFAULT_MODEL_ID }] } }),
      }),
    ),
    Layer.succeed(AccountService, stub<AccountService["Service"]>({ defaultFor: () => Effect.succeed({ id: "claude-default" }) })),
    Layer.succeed(TerminalService, stub<TerminalService["Service"]>()),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      const board = yield* Effect.gen(function* () {
        return yield* BoardService;
      }).pipe(Effect.provide(boardServiceLayer().pipe(Layer.provide(deps))));
      return yield* body(board, project.id);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const jira = (key: string, over: Partial<ImportedTicket> = {}): ImportedTicket => ({
  source: "jira",
  key,
  url: `https://acme.atlassian.net/browse/${key}`,
  title: `Ticket ${key}`,
  description: "<p>Steps:<br>1. <b>open</b></p>",
  priority: "Highest",
  type: "Bug",
  ...over,
});

describe("ticket import core", () => {
  test("the migration follows 0070 and adds the ticket columns", () => {
    const keys = Object.keys(migrations);
    expect(keys[keys.indexOf("0070_test_quarantine") + 1]).toBe("0071_card_source");
  });

  test("the mapping: plain-text description, High for the top level, type, link", () => {
    const t = prepareTicket(jira("att-7"));
    expect(t).toMatchObject({
      ok: true,
      key: "ATT-7",
      description: "Steps:\n1. open",
      priority: "high",
      type: "bug",
      url: "https://acme.atlassian.net/browse/att-7",
    });
    expect(prepareTicket(jira("nope"))).toMatchObject({ ok: false, skip: { reason: "not a ticket key" } });
    expect(prepareTicket(jira("ATT-8", { title: "  " }))).toMatchObject({ ok: false, skip: { reason: "no title" } });
  });

  test("new tickets become cards with their source, key and link; a re-import updates, never duplicates", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const first = yield* importTickets(board, { projectId, tickets: [jira("ATT-1"), jira("ATT-2")], column: "todo" });
        expect(first).toEqual({ added: ["ATT-1", "ATT-2"], updated: [], skipped: [] });
        const row = Option.getOrThrow(
          Option.fromNullishOr(yield* Cards.byTicket(projectId, "jira", "ATT-1")),
        );
        expect(row).toMatchObject({ column: "todo", source: "jira", sourceKey: "ATT-1", priority: "high", cardType: "bug" });
        expect(row.description).toBe("Steps:\n1. open");
        const view = (yield* board.snapshot(projectId)).cards.find((c) => c.id === row.id);
        expect(view).toMatchObject({ source: "jira", issueKey: "ATT-1", sourceUrl: "https://acme.atlassian.net/browse/ATT-1" });

        const again = yield* importTickets(board, {
          projectId,
          tickets: [jira("ATT-1", { title: "Renamed", priority: "Low", type: "Story" })],
          column: "backlog",
        });
        expect(again).toEqual({ added: [], updated: ["ATT-1"], skipped: [] });
        const after = (yield* Cards.listByProject(projectId)).filter((c) => c.sourceKey === "ATT-1");
        expect(after).toHaveLength(1);
        // Updated where it is (To do), not moved to the column the re-import asked for.
        expect(after[0]).toMatchObject({ title: "Renamed", priority: "low", cardType: "feature", column: "todo" });
      }),
    );
  });

  test("a card already further along is left alone and reported; the same key twice counts once", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        yield* importTickets(board, { projectId, tickets: [jira("ATT-3")], column: "backlog" });
        const row = (yield* Cards.byTicket(projectId, "jira", "ATT-3"))!;
        yield* Cards.move(row.id, "in_progress", "a0");
        const out = yield* importTickets(board, {
          projectId,
          tickets: [jira("ATT-3", { title: "Changed" }), jira("ATT-4"), jira("att-4")],
          column: "backlog",
        });
        expect(out).toEqual({
          added: ["ATT-4"],
          updated: [],
          skipped: [
            { key: "ATT-3", reason: "already on the board" },
            { key: "ATT-4", reason: "twice in this import" },
          ],
        });
        expect((yield* Cards.byTicket(projectId, "jira", "ATT-3"))!.title).toBe("Ticket ATT-3");
        // The same key from the other tracker is another ticket.
        const linear = yield* importTickets(board, {
          projectId,
          tickets: [{ source: "linear", key: "ATT-3", title: "Linear one", priority: "Urgent", labels: ["Feature"] }],
          column: "backlog",
        });
        expect(linear.added).toEqual(["ATT-3"]);
      }),
    );
  });

  test(`at most ${IMPORT_MAX} tickets per import`, async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        const tickets = Array.from({ length: IMPORT_MAX + 2 }, (_, i) => jira(`BIG-${i + 1}`, { description: "" }));
        const out = yield* importTickets(board, { projectId, tickets, column: "backlog" });
        expect(out.added).toHaveLength(IMPORT_MAX);
        expect(out.skipped).toEqual([
          { key: `BIG-${IMPORT_MAX + 1}`, reason: `over ${IMPORT_MAX} tickets` },
          { key: `BIG-${IMPORT_MAX + 2}`, reason: `over ${IMPORT_MAX} tickets` },
        ]);
      }),
    );
  }, 60_000);
});

describe("what a re-import may change", () => {
  const card = { kind: null, parentId: null, priority: "medium", cardType: null } as const;
  const t = { priority: "high", type: "chore" } as const;
  const owner = { agent: false, goalAllowed: true };
  const agent = { agent: true, goalAllowed: false };

  test("an Urgent card keeps its priority, whoever imports", () => {
    expect(updateRules({ ...card, priority: "urgent" }, t, owner)).toEqual({ priority: undefined, type: "chore" });
    expect(updateRules({ ...card, priority: "urgent" }, t, agent)).toEqual({ priority: undefined, type: "chore" });
  });

  test("an agent only fills an empty type; the owner's import sets it", () => {
    expect(updateRules({ ...card, cardType: "bug" }, t, agent)).toEqual({ priority: "high", type: undefined });
    expect(updateRules({ ...card, cardType: "bug" }, t, owner)).toEqual({ priority: "high", type: "chore" });
  });

  test("a goal is never rewritten; a goal's card only by who may manage the goal", () => {
    expect(updateRules({ ...card, kind: "goal" }, t, owner)).toEqual({ skip: IMPORT_UPDATE_SKIP.goal });
    expect(updateRules({ ...card, parentId: "g1" }, t, agent)).toEqual({ skip: IMPORT_UPDATE_SKIP.goalCard });
    expect(updateRules({ ...card, parentId: "g1" }, t, { agent: true, goalAllowed: true })).toEqual({ priority: "high", type: "chore" });
    expect(updateRules({ ...card, parentId: "g1" }, t, owner)).toEqual({ priority: "high", type: "chore" });
  });

  test("the CSV re-import keeps an owner-set Urgent", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        yield* importTickets(board, { projectId, tickets: [jira("ATT-11")], column: "backlog" });
        const row = (yield* Cards.byTicket(projectId, "jira", "ATT-11"))!;
        yield* Cards.setPriority(row.id, "urgent");
        const out = yield* importTickets(board, { projectId, tickets: [jira("ATT-11", { title: "Again" })], column: "backlog" });
        expect(out.updated).toEqual(["ATT-11"]);
        expect((yield* Cards.byTicket(projectId, "jira", "ATT-11"))).toMatchObject({ title: "Again", priority: "urgent" });
      }),
    );
  });
});

describe("a remote non-owner's re-import", () => {
  test("rewriting the card's prompt records them on it (C1), as board_update_card does", async () => {
    await withBoard((board, projectId) =>
      Effect.gen(function* () {
        yield* importTickets(board, { projectId, tickets: [jira("ATT-21")], column: "backlog" });
        const row = (yield* Cards.byTicket(projectId, "jira", "ATT-21"))!;
        expect(row.nonOwnerAuthor).toBeNull();
        const t = prepareTicket(jira("ATT-21", { title: "Rewritten by a guest" }));
        if (!t.ok) throw new Error("not prepared");
        const out = yield* importOne(board, {
          projectId,
          ticket: t,
          column: "backlog",
          by: "by Claude",
          extra: { nonOwnerAuthor: "remote-acc-1" },
          agent: { mayManageGoal: () => Effect.succeed(false) },
        });
        expect(out).toMatchObject({ kind: "updated", cardId: row.id });
        expect((yield* Cards.byTicket(projectId, "jira", "ATT-21"))).toMatchObject({
          title: "Rewritten by a guest",
          nonOwnerAuthor: "remote-acc-1",
        });
      }),
    );
  });
});

describe("an agent's ticket arguments", () => {
  test("none, the ticket, or a refusal", () => {
    expect(ticketArgs({ title: "x" })).toBeUndefined();
    expect(ticketArgs({ source: "linear", sourceKey: "eng-42", sourceUrl: "https://linear.app/acme/issue/ENG-42" })).toEqual({
      source: "linear",
      key: "ENG-42",
      url: "https://linear.app/acme/issue/ENG-42",
    });
    expect(ticketArgs({ source: "jira", sourceKey: "ATT-1" })).toEqual({ source: "jira", key: "ATT-1", url: null });
    expect(ticketArgs({ source: "github", sourceKey: "ATT-1" })).toEqual({ refused: TICKET_ARGS_COPY.source });
    expect(ticketArgs({ source: "jira", sourceKey: "nope" })).toEqual({ refused: TICKET_ARGS_COPY.key });
    expect(ticketArgs({ source: "jira", sourceKey: "ATT-1", sourceUrl: "javascript:x" })).toEqual({ refused: TICKET_ARGS_COPY.url });
  });
});
