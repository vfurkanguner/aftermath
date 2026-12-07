import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BoardColumn, isArchived, needsYouOf } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import type { SqlClient } from "effect/sql";
import { afterEach, describe, expect, test } from "vite-plus/test";
import * as CardRuns from "../db/card-runs.js";
import * as Cards from "../db/cards.js";
import { dbLayer } from "../db/client.js";
import * as Projects from "../db/projects.js";
import { ARCHIVED_MESSAGE, archiveWrite, CANCELLED_MESSAGE } from "./engine.js";

/*
 * 2026-12-07: cancelled cards leave "Needs you" and are archived instead (the Backlog's closed
 * "Archived (N)" group). The owner archives a Backlog card by hand (card menu → Archive), and
 * `board_stop_card` with `cancel` archives too (the same `cancelled` attention in Backlog).
 * "Restore to Backlog" is the only way back, and it starts nothing.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const boot = <A>(column: BoardColumn, body: Effect.Effect<A, unknown, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "archive-"));
  dirs.push(dir);
  return Effect.runPromise(
    Effect.gen(function* () {
      const project = yield* Projects.insertOrGet({ name: "p", path: join(dir, "proj") });
      yield* Cards.insert({
        id: "card-1",
        projectId: project.id,
        column,
        rank: "a0",
        title: "t",
        description: "",
        agent: "claude",
        model: "m",
        permissionMode: "auto",
        accountId: "claude-default",
      });
      return yield* body;
    }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
  );
};

const card = () => Cards.get("card-1").pipe(Effect.map(Option.getOrThrow));
/** What the board shows for a card with no live run: its badge is its attention. */
const shown = (row: { column: BoardColumn; attention: string | null }) => ({
  column: row.column,
  badge: row.attention as "cancelled" | null,
});

describe("archiveWrite: Archive and Restore to Backlog", () => {
  test("the owner's Archive marks a Backlog card cancelled: archived, not in Needs you", async () => {
    await boot(
      "backlog",
      Effect.gen(function* () {
        expect(yield* archiveWrite("card-1", true)).toBe("archived");
        const now = yield* card();
        expect(now).toMatchObject({ column: "backlog", attention: "cancelled", lastError: ARCHIVED_MESSAGE });
        expect(isArchived(shown(now))).toBe(true);
        expect(needsYouOf({ ...shown(now) } as never)).toBeNull();
        // Twice: nothing changes.
        expect(yield* archiveWrite("card-1", true)).toBe("unchanged");
      }),
    );
  });

  test("a card cancelled from the owner's chat is archived the same way, and restores the same way", async () => {
    await boot(
      "backlog",
      Effect.gen(function* () {
        // `board_stop_card` with `cancel` writes this (agent-tools).
        yield* Cards.setAttention("card-1", "cancelled", CANCELLED_MESSAGE);
        expect(isArchived(shown(yield* card()))).toBe(true);
        expect(yield* archiveWrite("card-1", false)).toBe("restored");
        const now = yield* card();
        expect(now).toMatchObject({ column: "backlog", attention: null, lastError: null });
        expect(isArchived(shown(now))).toBe(false);
      }),
    );
  });

  test("restore puts the card back in Backlog and starts nothing", async () => {
    await boot(
      "backlog",
      Effect.gen(function* () {
        yield* archiveWrite("card-1", true);
        expect(yield* archiveWrite("card-1", false)).toBe("restored");
        expect((yield* card()).column).toBe("backlog");
        expect(yield* CardRuns.listForCard("card-1", 10)).toEqual([]);
        // Restoring a card that is not archived changes nothing.
        expect(yield* archiveWrite("card-1", false)).toBe("unchanged");
      }),
    );
  });

  test("only a Backlog card can be archived or restored", async () => {
    await boot(
      "todo",
      Effect.gen(function* () {
        expect(yield* archiveWrite("card-1", true)).toBe("column");
        expect((yield* card()).attention).toBeNull();
      }),
    );
    await boot(
      "backlog",
      Effect.gen(function* () {
        expect(yield* archiveWrite("nope", true)).toBe("gone");
      }),
    );
  });

  test("archiving replaces another flag the Backlog card had", async () => {
    await boot(
      "backlog",
      Effect.gen(function* () {
        yield* Cards.setAttention("card-1", "interrupted", null);
        expect(yield* archiveWrite("card-1", true)).toBe("archived");
        expect((yield* card()).attention).toBe("cancelled");
      }),
    );
  });
});
