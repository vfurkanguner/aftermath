import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumnDef, defaultBoardColumns } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { boardDefaultAccountFor } from "./board-agents.js";
import { boardColumnsKey, columnBackTo, inStageNext } from "./board-columns.js";
import { duplicateBoard } from "./board-duplicate.js";

/* UI v3 P8a: within-stage steps, Undo's column, archive, icon, duplicate, the board's account. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const withDb = <A>(body: (dir: string) => Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "board-p8a-"));
  dirs.push(dir);
  return Effect.runPromise(body(dir).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie));
};

/** Code review → Security review → QA (all Review), QA sending changes back to Code review. */
const chain = (): BoardColumnDef[] => {
  const cols: BoardColumnDef[] = defaultBoardColumns().map((c) => (c.id === "review" ? { ...c, onApproved: "security" } : c));
  const at = cols.findIndex((c) => c.id === "review") + 1;
  cols.splice(
    at,
    0,
    { id: "security", name: "Security review", countsAs: "review", action: "security", onApproved: "qa", onChangesRequested: "review" },
    { id: "qa", name: "QA", countsAs: "review", action: "ask", onApproved: "review", onChangesRequested: "review" },
  );
  return cols;
};

describe("inStageNext", () => {
  const cols = chain();
  test("an approve follows onApproved to a later column of the stage", () => {
    expect(inStageNext(cols, "review", null, "approve")?.id).toBe("security");
    expect(inStageNext(cols, "review", "security", "approve")?.id).toBe("qa");
  });
  test("an approve never goes back up the stage: the chain ends", () => {
    expect(inStageNext(cols, "review", "qa", "approve")).toBeNull();
  });
  test("changes follow onChangesRequested to another column of the stage", () => {
    expect(inStageNext(cols, "review", "security", "changes")?.id).toBe("review");
    expect(inStageNext(cols, "review", null, "changes")).toBeNull();
  });
  test("a next step in another stage is the engine's routing, not a step within the stage", () => {
    const fixed = defaultBoardColumns().map((c) => (c.id === "review" ? { ...c, onApproved: "test" } : c));
    expect(inStageNext(fixed, "review", null, "approve")).toBeNull();
  });
  test("a step to itself is none", () => {
    const self = defaultBoardColumns().map((c) => (c.id === "review" ? { ...c, onApproved: "review" } : c));
    expect(inStageNext(self, "review", "review", "approve")).toBeNull();
  });
});

describe("columnBackTo", () => {
  test("Undo goes back to the column the card left, while it counts as that stage", () => {
    const cols = chain();
    expect(columnBackTo(cols, "review", "security")).toBe("security");
    expect(columnBackTo(cols, "todo", "security")).toBeNull();
    expect(columnBackTo(cols, "review", "gone")).toBeNull();
    expect(columnBackTo(cols, "review", null)).toBeNull();
  });
});

describe("boardDefaultAccountFor", () => {
  test("the board's account only for a card of its kind", () => {
    const kind = (id: string) => (id === "a1" ? ("claude" as const) : undefined);
    expect(boardDefaultAccountFor("a1", "claude", kind)).toBe("a1");
    expect(boardDefaultAccountFor("a1", "codex", kind)).toBeUndefined();
    expect(boardDefaultAccountFor("gone", "claude", kind)).toBeUndefined();
    expect(boardDefaultAccountFor(null, "claude", kind)).toBeUndefined();
  });
});

describe("archive and icon", () => {
  test("archiving keeps the project and marks it; restoring clears it", () =>
    withDb((dir) =>
      Effect.gen(function* () {
        mkdirSync(join(dir, "proj"));
        const p = yield* Projects.insertOrGet({ name: "proj", path: join(dir, "proj") });
        expect(p.archivedAt).toBeUndefined();
        yield* Projects.setArchived(p.id, true);
        const archived = Option.getOrThrow(yield* Projects.get(p.id));
        expect(typeof archived.archivedAt).toBe("string");
        expect((yield* Projects.archivedIds).has(p.id)).toBe(true);
        // Archiving again keeps the first time.
        yield* Projects.setArchived(p.id, true);
        expect(Option.getOrThrow(yield* Projects.get(p.id)).archivedAt).toBe(archived.archivedAt);
        yield* Projects.setArchived(p.id, false);
        expect(Option.getOrThrow(yield* Projects.get(p.id)).archivedAt).toBeUndefined();
        expect((yield* Projects.list()).length).toBe(1);
      }),
    ));
  test("an icon is stored and cleared; an unknown stored name is no icon", () =>
    withDb((dir) =>
      Effect.gen(function* () {
        mkdirSync(join(dir, "proj"));
        const p = yield* Projects.insertOrGet({ name: "proj", path: join(dir, "proj") });
        yield* Projects.setIcon(p.id, "bug");
        expect(Option.getOrThrow(yield* Projects.get(p.id)).icon).toBe("bug");
        yield* Projects.setIcon(p.id, "not-an-icon");
        expect(Option.getOrThrow(yield* Projects.get(p.id)).icon).toBeUndefined();
        yield* Projects.setIcon(p.id, null);
        expect(Option.getOrThrow(yield* Projects.get(p.id)).icon).toBeUndefined();
      }),
    ));
});

describe("duplicateBoard", () => {
  test("a new project for the other checkout with the board's settings, icon and a derived key; no sharing", () =>
    withDb((dir) =>
      Effect.gen(function* () {
        mkdirSync(join(dir, "proj"));
        const src = yield* Projects.insertOrGet({ name: "aftermath", path: join(dir, "proj") });
        yield* Projects.setIcon(src.id, "code");
        yield* Settings.set(boardColumnsKey(src.id), "[]");
        yield* Settings.set(`merge.checks.${src.id}`, '{"checks":["pnpm test"]}');
        yield* Settings.set(`board.rules.${src.id}`, "[]");
        yield* Settings.set(`board.autoPipeline.${src.id}`, "false");
        yield* Settings.set(`board.shared.${src.id}`, "true");
        yield* Settings.set(`merge.paused.${src.id}`, "true");
        const source = Option.getOrThrow(yield* Projects.get(src.id));
        const copy = yield* duplicateBoard(source, { path: join(dir, "clone"), name: "aftermath copy" });
        expect(copy).not.toBeNull();
        expect(copy!.id).not.toBe(src.id);
        expect(copy!.name).toBe("aftermath copy");
        expect(copy!.icon).toBe("code");
        expect(copy!.cardKey).toBe("AFT2");
        const get = (k: string) => Effect.map(Settings.get(`${k}.${copy!.id}`), Option.getOrNull);
        expect(yield* get("board.columns")).toBe("[]");
        expect(yield* get("merge.checks")).toBe('{"checks":["pnpm test"]}');
        expect(yield* get("board.rules")).toBe("[]");
        expect(yield* get("board.autoPipeline")).toBe("false");
        expect(yield* get("board.shared")).toBeNull();
        expect(yield* get("merge.paused")).toBeNull();
      }),
    ));
  test("a checkout a board already runs is refused and nothing is written", () =>
    withDb((dir) =>
      Effect.gen(function* () {
        mkdirSync(join(dir, "proj"));
        const src = yield* Projects.insertOrGet({ name: "aftermath", path: join(dir, "proj") });
        expect(yield* duplicateBoard(src, { path: join(dir, "proj"), name: "x" })).toBeNull();
        expect((yield* Projects.list()).length).toBe(1);
      }),
    ));
});
