import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WATCHDOG_DEFAULTS } from "@aftermath/contracts";
import { Effect, Option } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import {
  effectiveSettings,
  overriddenFields,
  parseOverride,
  type ProjectBoardSettings,
  readAllOverrides,
  writeProjectOverrides,
} from "./board-project-settings.js";

/* UI v3 P7a: a board's own settings over the global ones. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GLOBAL: ProjectBoardSettings = {
  agentsManageCards: true,
  agentRunDepth: 2,
  autoPipeline: true,
  updateFromMain: true,
  autoRounds: 3,
  watchdog: WATCHDOG_DEFAULTS,
};

describe("parseOverride", () => {
  test("a readable value is the override; anything else is none (the global value applies)", () => {
    expect(parseOverride("autoPipeline", "false")).toBe(false);
    expect(parseOverride("autoPipeline", "nope")).toBeUndefined();
    expect(parseOverride("autoRounds", "5")).toBe(5);
    expect(parseOverride("autoRounds", "0")).toBeUndefined();
    expect(parseOverride("autoRounds", "5.5")).toBeUndefined();
    expect(parseOverride("watchdog", JSON.stringify({ ...WATCHDOG_DEFAULTS, idleMin: 7 }))).toEqual({ ...WATCHDOG_DEFAULTS, idleMin: 7 });
    expect(parseOverride("watchdog", JSON.stringify({ idleMin: 7 }))).toBeUndefined();
    expect(parseOverride("watchdog", "{")).toBeUndefined();
  });
});

describe("effective settings", () => {
  test("a board's overrides win field by field; none is the global values", () => {
    expect(effectiveSettings(GLOBAL, undefined)).toBe(GLOBAL);
    expect(effectiveSettings(GLOBAL, { autoPipeline: false })).toEqual({ ...GLOBAL, autoPipeline: false });
    expect(overriddenFields({ autoRounds: 1, autoPipeline: false })).toEqual(["autoPipeline", "autoRounds"]);
  });
});

describe("stored overrides", () => {
  test("written as <global key>.<projectId>, read back for every board, reset drops them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "board-project-settings-"));
    dirs.push(dir);
    await Effect.runPromise(
      Effect.gen(function* () {
        const a = yield* writeProjectOverrides("p1", undefined, { autoPipeline: false, autoRounds: 5 }, []);
        expect(a).toEqual({ autoPipeline: false, autoRounds: 5 });
        yield* writeProjectOverrides("p2", undefined, { updateFromMain: false }, []);
        expect(Option.getOrNull(yield* Settings.get("board.autoPipeline.p1"))).toBe("false");
        // The global key is untouched.
        expect(Option.isNone(yield* Settings.get("board.autoPipeline"))).toBe(true);
        // An unreadable stored value is no override.
        yield* Settings.set("board.autoRounds.p2", "99");
        const all = yield* readAllOverrides;
        expect(all.get("p1")).toEqual({ autoPipeline: false, autoRounds: 5 });
        expect(all.get("p2")).toEqual({ updateFromMain: false });
        const after = yield* writeProjectOverrides("p1", a, { agentRunDepth: 1 }, ["autoPipeline"]);
        expect(after).toEqual({ autoRounds: 5, agentRunDepth: 1 });
        expect(Option.isNone(yield* Settings.get("board.autoPipeline.p1"))).toBe(true);
      }).pipe(Effect.provide(dbLayer(dir)), Effect.scoped, Effect.orDie),
    );
  });
});
