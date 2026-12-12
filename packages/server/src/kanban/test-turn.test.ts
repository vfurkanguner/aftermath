import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_TEST_TURN_KEY_PREFIX, TEST_TURN_DEFAULT, TEST_TURN_MODES } from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import { parseTestTurn, projectKey, readTestSettings, TEST_TURN_LINES, testTurnDecision } from "./e2e-config.js";

/** The project's "Test-writing turn": when a move into Test skips the agent turn and runs the suite. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "test-turn-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped));
};

test("auto (the default) skips the turn when the change already touches an e2e spec", () => {
  expect(TEST_TURN_DEFAULT).toBe("auto");
  expect(testTurnDecision("auto", true, true)).toEqual({ skip: true, reason: "has-specs" });
  expect(testTurnDecision("auto", true, false)).toEqual({ skip: false, reason: "no-specs" });
  // Unknown (git failed): the turn runs.
  expect(testTurnDecision("auto", true, null)).toEqual({ skip: false, reason: "no-specs" });
});

test("never runs the suite only; always runs the turn even when the change has specs", () => {
  expect(testTurnDecision("never", true, null)).toEqual({ skip: true, reason: "suite-only" });
  expect(testTurnDecision("never", true, false)).toEqual({ skip: true, reason: "suite-only" });
  expect(testTurnDecision("always", true, true)).toEqual({ skip: false, reason: "always" });
});

test("a sandboxed suite always gets its turn: its policy is the turn's own (K-R13)", () => {
  for (const mode of TEST_TURN_MODES) {
    expect(testTurnDecision(mode, false, true).skip).toBe(false);
  }
  expect(testTurnDecision("never", false, null).reason).toBe("sandboxed");
  expect(testTurnDecision("auto", false, true).reason).toBe("sandboxed");
});

test("every path the engine can take has its own activity line, saying which it is", () => {
  expect(TEST_TURN_LINES["has-specs"]).toMatch(/suite only/);
  expect(TEST_TURN_LINES["suite-only"]).toMatch(/suite only/);
  for (const r of ["always", "sandboxed", "no-specs"] as const) expect(TEST_TURN_LINES[r]).toMatch(/writing e2e tests first/);
});

test("the engine asks for the spec check only when it can matter, and branches on the decision", () => {
  // Engine wiring (start of a test run, engine.ts): the git read happens only for auto with an
  // unsandboxed suite, and a skip goes straight to `beginSuiteOnly` (no `send`, no turn).
  const engine = readFileSync(new URL("./engine.ts", import.meta.url), "utf8");
  // Risk policy: a strict card's mode is `always` (`turnMode`), else the project's.
  expect(engine).toMatch(/const turnMode = effectiveRisk\(cardRiskOfRow\(card\.value\)\) === "strict" \? "always" : setup\.testTurn;/);
  expect(engine).toMatch(/turnMode === "auto" && setup\.unsandboxed\s*\?\s*yield\* worktreeChangeTouches\(/);
  expect(engine).toMatch(/testTurnDecision\(turnMode, setup\.unsandboxed, touchesSpecs\)/);
  expect(engine).toMatch(/if \(path\.skip\) \{\s*yield\* beginSuiteOnly\(run\);\s*yield\* changed\(run\.projectId\);\s*\/\/[^\n]*\n\s*yield\* promote;\s*return;/);
  expect(engine).toMatch(/run\.phase = "suite";\s*yield\* logRun\(run\.id, "suite-only"\);\s*yield\* forkSuite\(run\);/);
});

test("stored per project; anything unknown reads as the default", async () => {
  expect(parseTestTurn("never")).toBe("never");
  expect(parseTestTurn(" always ")).toBe("always");
  expect(parseTestTurn("")).toBe("auto");
  expect(parseTestTurn("bogus")).toBe("auto");
  const [before, on, other] = await boot(
    Effect.gen(function* () {
      const before = (yield* readTestSettings("p1")).testTurn;
      yield* Settings.set(projectKey(BOARD_TEST_TURN_KEY_PREFIX, "p1"), "never");
      return [before, (yield* readTestSettings("p1")).testTurn, (yield* readTestSettings("p2")).testTurn] as const;
    }),
  );
  expect([before, on, other]).toEqual(["auto", "never", "auto"]);
});
