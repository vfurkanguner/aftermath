import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumnDef, CLAUDE_MODELS, defaultBoardColumns } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { turnEffort } from "../chat/chat-service.js";
import {
  boardColumnsKey,
  columnEffort,
  columnTurnAppend,
  columnWaits,
  dispatchCapacity,
  landingColumnDefId,
  parseBoardColumns,
  readAllBoardColumns,
  readBoardColumns,
  writeBoardColumns,
} from "./board-columns.js";

/* UI v3 P7b: custom columns on the server (storage, landing, prompts, WIP). */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const run = <A>(body: (projectId: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "board-columns-"));
  dirs.push(dir);
  mkdirSync(join(dir, "proj"));
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      return yield* body(project.id);
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

/** The fixed columns with a Security review after Code review and a Research column before In progress. */
const custom = (): BoardColumnDef[] => {
  const cols: BoardColumnDef[] = defaultBoardColumns().map((c) =>
    c.id === "review" ? { ...c, onApproved: "test", onChangesRequested: "research" } : c,
  );
  cols.splice(2, 0, { id: "research", name: "Research", countsAs: "in_progress", action: "research", wip: 2 });
  cols.splice(cols.findIndex((c) => c.id === "review") + 1, 0, {
    id: "security",
    name: "Security review",
    countsAs: "review",
    action: "security",
    prompt: "  Check {card.title}.  ",
  });
  return cols;
};

describe("landingColumnDefId", () => {
  const cols = custom();
  test("an explicit column counts only for its own stage", () => {
    expect(landingColumnDefId(cols, "todo", null, "review", "security")).toBe("security");
    expect(landingColumnDefId(cols, "todo", null, "test", "security")).toBeNull();
  });
  test("a reorder keeps the card's column", () => {
    expect(landingColumnDefId(cols, "review", "security", "review")).toBe("security");
    expect(landingColumnDefId(cols, "review", null, "review")).toBeNull();
  });
  test("forward follows onApproved, back onChangesRequested, only where the engine sends the card", () => {
    expect(landingColumnDefId(cols, "review", null, "test")).toBe("test");
    expect(landingColumnDefId(cols, "review", null, "in_progress")).toBe("research");
    // Security review names no next step: the stage's first column.
    expect(landingColumnDefId(cols, "review", "security", "in_progress")).toBeNull();
    // A next step in another stage than the engine's target is ignored.
    expect(landingColumnDefId(cols, "review", null, "merge")).toBeNull();
  });
});

describe("columns that wait, turn text, WIP", () => {
  const cols = custom();
  test("only an ask or none Review column waits", () => {
    expect(columnWaits(cols.find((c) => c.id === "security"))).toBe(false);
    expect(columnWaits({ id: "ok", name: "Approve", countsAs: "review", action: "ask" })).toBe(true);
    expect(columnWaits({ id: "ok", name: "Hold", countsAs: "review", action: "none" })).toBe(true);
    expect(columnWaits({ id: "todo", name: "To do", countsAs: "todo" })).toBe(false);
    expect(columnWaits(undefined)).toBe(false);
  });
  test("an action's instruction and the column prompt, card fields filled in", () => {
    const text = columnTurnAppend(cols.find((c) => c.id === "security"), { title: "Fix login", description: "d" });
    expect(text).toContain('Board column "Security review":');
    expect(text).toContain("security check");
    expect(text).toContain("Check Fix login.");
    // A fixed column with no prompt adds nothing.
    expect(columnTurnAppend(cols.find((c) => c.id === "review"), { title: "t", description: "" })).toBeNull();
  });
  test("capacity is the first Started column's limit less its cards", () => {
    const cards = [
      { column: "in_progress" as const, columnDefId: null },
      { column: "in_progress" as const, columnDefId: "in_progress" },
      { column: "review" as const, columnDefId: null },
    ];
    expect(dispatchCapacity(cols, cards)).toBe(1);
    expect(dispatchCapacity(cols, [...cards, { column: "in_progress", columnDefId: "research" }])).toBe(0);
    expect(dispatchCapacity(defaultBoardColumns(), cards)).toBeUndefined();
  });
  test("an unreadable or invalid stored value is no columns", () => {
    expect(parseBoardColumns("{")).toBeNull();
    expect(parseBoardColumns(JSON.stringify([{ id: "x", name: "X", countsAs: "todo" }]))).toBeNull();
    expect(parseBoardColumns(JSON.stringify(custom()))).toHaveLength(9);
  });
});

describe("writeBoardColumns", () => {
  test("stores cleaned columns, reads them back, and an empty list goes back to the fixed ones", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const saved = yield* writeBoardColumns(projectId, custom());
        expect(saved.custom).toBe(true);
        expect(saved.columns.find((c) => c.id === "security")?.prompt).toBe("Check {card.title}.");
        expect((yield* readBoardColumns(projectId)).map((c) => c.id)).toContain("security");
        expect((yield* readAllBoardColumns).get(projectId)).toHaveLength(9);
        const reset = yield* writeBoardColumns(projectId, []);
        expect(reset).toMatchObject({ custom: false, columns: defaultBoardColumns() });
        expect(Option.isNone(yield* Settings.get(boardColumnsKey(projectId)))).toBe(true);
      }),
    );
  });
  test("invalid columns fail and write nothing", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        const err = yield* writeBoardColumns(projectId, custom().filter((c) => c.countsAs !== "test")).pipe(Effect.flip);
        expect(err).toMatchObject({ _tag: "CardInvalid", reason: "board-columns" });
        expect(Option.isNone(yield* Settings.get(boardColumnsKey(projectId)))).toBe(true);
      }),
    );
  });
  test("a card whose column is gone goes back to its stage's first; a stage change clears it", async () => {
    await run((projectId) =>
      Effect.gen(function* () {
        yield* Cards.insert({
          id: "c1",
          projectId,
          column: "review",
          rank: "a0",
          title: "t",
          description: "",
          agent: "claude",
          model: "m",
          permissionMode: "auto",
          accountId: "claude-default",
        });
        yield* writeBoardColumns(projectId, custom());
        yield* Cards.setColumnDef("c1", "security");
        expect((yield* Cards.get("c1")).pipe(Option.map((c) => c.columnDefId), Option.getOrNull)).toBe("security");
        yield* writeBoardColumns(projectId, custom().filter((c) => c.id !== "security"));
        expect((yield* Cards.get("c1")).pipe(Option.map((c) => c.columnDefId), Option.getOrNull)).toBeNull();
        yield* Cards.setColumnDef("c1", "review");
        yield* Cards.move("c1", "review", "a1");
        expect((yield* Cards.get("c1")).pipe(Option.map((c) => c.columnDefId), Option.getOrNull)).toBe("review");
        yield* Cards.move("c1", "test", "a0");
        expect((yield* Cards.get("c1")).pipe(Option.map((c) => c.columnDefId), Option.getOrNull)).toBeNull();
      }),
    );
  });
});

describe("Settings.listPrefix", () => {
  test("matches the prefix literally (no LIKE wildcards)", async () => {
    await run(() =>
      Effect.gen(function* () {
        yield* Settings.set("board.columns.p_1", "a");
        yield* Settings.set("board.columnsXp", "b");
        yield* Settings.set("board.columns.p%2", "c");
        expect((yield* Settings.listPrefix("board.columns.")).map(([k]) => k)).toEqual(["board.columns.p%2", "board.columns.p_1"]);
        expect((yield* Settings.listPrefix("board.columns.p_")).map(([k]) => k)).toEqual(["board.columns.p_1"]);
      }),
    );
  });
});

/** AFT-642 review fix: a column's effort reaches the chat it starts, and the turn sends only what the model offers. */
describe("column effort", () => {
  const review = (provider: "claude" | "codex", effort: "low" | "medium" | "high" | "max") => ({
    ...defaultBoardColumns().find((c) => c.id === "review")!,
    agent: { provider, model: "m", effort },
  });
  const codexModels = [{ id: "gpt-5.5", label: "GPT-5.5", efforts: ["minimal", "low", "medium", "high", "xhigh"] }];

  test("the column's effort goes to a chat of the column's agent, none to another agent's", () => {
    expect(columnEffort(review("claude", "max"), "claude")).toEqual({ effort: "max" });
    expect(columnEffort(review("claude", "max"), "codex")).toEqual({});
    expect(columnEffort(defaultBoardColumns()[0], "claude")).toEqual({});
  });

  test("a Codex column at Max starts its turns at the model's default, never with an effort Codex rejects", () => {
    const stored = columnEffort(review("codex", "max"), "codex").effort;
    expect(stored).toBe("max");
    expect(turnEffort(codexModels, "gpt-5.5", stored)).toEqual({});
    expect(turnEffort(codexModels, "gpt-5.5", columnEffort(review("codex", "high"), "codex").effort)).toEqual({ effort: "high" });
    // A Claude column at Max on Haiku (no effort): none sent either.
    expect(turnEffort(CLAUDE_MODELS, "claude-haiku-5-5", columnEffort(review("claude", "max"), "claude").effort)).toEqual({});
  });
});
