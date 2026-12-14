import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_PRESET_KEY_PREFIX, PRESET_MAX_CHARS, REVIEW_DISALLOWED_TOOLS, type CardRunKind } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { DEFAULT_PRESETS, presetKindFor, presetTurnOptions, readPresets, resolvePreset, writePresets } from "./presets.js";

/** Kanban agent pipeline (Task 2): column presets. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "presets-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped));
};

test("presetKindFor maps each run kind", () => {
  const implement: CardRunKind[] = ["first", "continue", "fix", "resume", "reply"];
  for (const kind of implement) expect(presetKindFor(kind, true)).toBe("implement");
  expect(presetKindFor("review", false)).toBe("review");
  expect(presetKindFor("test", true)).toBe("test");
  expect(presetKindFor("setup", true)).toBeNull();
  expect(presetKindFor(null, true)).toBe("implement");
  expect(presetKindFor(null, false)).toBeNull();
});

test("resolvePreset falls back to the default when empty", () => {
  expect(resolvePreset("review", "  ")).toBe(DEFAULT_PRESETS.review);
  expect(resolvePreset("review", "")).toBe(DEFAULT_PRESETS.review);
  expect(resolvePreset("review", "X")).toBe("X");
});

test("shipped defaults carry the spec's content", () => {
  expect(DEFAULT_PRESETS.review).toContain("board_submit_review");
  expect(DEFAULT_PRESETS.review).toContain("file:line");
  expect(DEFAULT_PRESETS.review).toContain("CLAUDE.md");
  expect(DEFAULT_PRESETS.implement).toContain("commit");
  // The sandbox's by-design limits are named, so they are not reported as Harness problems.
  expect(DEFAULT_PRESETS.implement).toContain("/bin/ps");
  expect(DEFAULT_PRESETS.implement).toContain("board_run_e2e");
  expect(DEFAULT_PRESETS.test).toContain("acceptance");
  expect(DEFAULT_PRESETS.test.includes("\n")).toBe(false);
});

test("presets round-trip per project; empty deletes; too long is refused", async () => {
  const result = await boot(
    Effect.gen(function* () {
      const empty = yield* readPresets("p1");
      yield* writePresets("p1", { implement: "  IMPL  ", review: "REV" });
      const written = yield* readPresets("p1");
      const other = yield* readPresets("p2");
      yield* writePresets("p1", { review: "   " });
      const cleared = yield* readPresets("p1");
      const reviewKey = yield* Settings.get(`${BOARD_PRESET_KEY_PREFIX.review}.p1`);
      const tooLong = yield* writePresets("p1", { test: "x".repeat(PRESET_MAX_CHARS + 1), implement: "NEW" }).pipe(Effect.flip);
      const afterRefusal = yield* readPresets("p1");
      yield* writePresets("p1", { test: "x".repeat(PRESET_MAX_CHARS) });
      const atMax = yield* readPresets("p1");
      return { empty, written, other, cleared, reviewKey, tooLong, afterRefusal, atMax };
    }),
  );
  expect(result.empty).toEqual({ implement: "", review: "", test: "" });
  expect(result.written).toEqual({ implement: "IMPL", review: "REV", test: "" });
  expect(result.other).toEqual({ implement: "", review: "", test: "" });
  expect(result.cleared).toEqual({ implement: "IMPL", review: "", test: "" });
  expect(Option.isNone(result.reviewKey)).toBe(true);
  expect(result.tooLong._tag).toBe("CardInvalid");
  expect(result.tooLong.reason).toBe("preset");
  // Nothing of a refused patch is written.
  expect(result.afterRefusal.implement).toBe("IMPL");
  expect(result.atMax.test.length).toBe(PRESET_MAX_CHARS);
});

test("writePresets is one transaction: a row that fails to write rolls back the others", async () => {
  const result = await boot(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // Fails the second row (`review`) of the write, after `implement` was written.
      yield* sql.unsafe(
        `CREATE TRIGGER fail_review_preset BEFORE INSERT ON settings WHEN NEW.key = '${BOARD_PRESET_KEY_PREFIX.review}.p1'
         BEGIN SELECT RAISE(ABORT, 'boom'); END`,
      );
      const exit = yield* Effect.exit(writePresets("p1", { implement: "IMPL", review: "REV" }));
      const after = yield* readPresets("p1");
      return { failed: exit._tag === "Failure", after };
    }),
  );
  expect(result.failed).toBe(true);
  expect(result.after).toEqual({ implement: "", review: "", test: "" });
});

test("a review turn keeps its restrictions when the preset read fails", async () => {
  const failed = Effect.fail(new Error("database locked"));
  const review = await Effect.runPromise(presetTurnOptions("review", true, failed));
  expect(review.disallowedTools).toEqual(REVIEW_DISALLOWED_TOOLS);
  expect(review.systemPromptAppend).toBe(DEFAULT_PRESETS.review);
  const stored = Effect.succeed({ implement: "IMPL", review: "REV", test: "" });
  const ok = await Effect.runPromise(presetTurnOptions("review", true, stored));
  expect(ok).toEqual({ systemPromptAppend: "REV", disallowedTools: REVIEW_DISALLOWED_TOOLS });
  // Any other turn: the preset only, and a failed read stays a failure (the caller logs it).
  expect(await Effect.runPromise(presetTurnOptions("implement", false, stored))).toEqual({ systemPromptAppend: "IMPL" });
  expect(await Effect.runPromise(presetTurnOptions("test", false, stored))).toEqual({ systemPromptAppend: DEFAULT_PRESETS.test });
  const other = await Effect.runPromise(Effect.result(presetTurnOptions("implement", false, failed)));
  expect(other._tag).toBe("Failure");
});
