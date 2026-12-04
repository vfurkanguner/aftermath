import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BOARD_SUITE_UNSANDBOXED_KEY_PREFIX,
  OWNER_ONLY_TEST_SETTINGS,
  setUpE2eMissingCopy,
  touchesOwnerOnlyTestSettings,
} from "@aftermath/contracts";
import { Effect } from "effect";
import { SqlClient } from "effect/sql";
import { afterEach, expect, test } from "vite-plus/test";
import { dbLayer } from "../db/client.js";
import * as Settings from "../db/settings.js";
import {
  parseSuiteUnsandboxed,
  projectKey,
  readTestSettings,
  suiteSandboxPolicy,
  suiteUnsandboxedValue,
} from "./e2e-config.js";

/** "Run the test suite outside the sandbox": who may set it, how it is stored, what it changes. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const boot = <A, E>(body: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> => {
  const dir = mkdtempSync(join(tmpdir(), "suite-unsandboxed-"));
  dirs.push(dir);
  return Effect.runPromise(body.pipe(Effect.provide(dbLayer(dir)), Effect.scoped));
};

const POLICY = { kind: "seatbelt" } as const;

test("off (the default) keeps the turn's policy, and an unknown policy stays unknown (no suite)", () => {
  expect(suiteSandboxPolicy(false, () => POLICY)).toBe(POLICY);
  expect(suiteSandboxPolicy(false, () => null)).toBeNull();
  expect(suiteSandboxPolicy(false, () => undefined)).toBeUndefined();
});

test("on runs the suite with no policy, without even asking for the turn's", () => {
  let asked = false;
  const policy = suiteSandboxPolicy(true, () => {
    asked = true;
    return POLICY;
  });
  expect(policy).toBeNull();
  expect(asked).toBe(false);
});

test("only exactly '1' turns it on", () => {
  expect(suiteUnsandboxedValue(true)).toBe("1");
  expect(suiteUnsandboxedValue(false)).toBe("");
  expect(parseSuiteUnsandboxed("1")).toBe(true);
  expect(parseSuiteUnsandboxed(" 1 ")).toBe(true);
  for (const v of ["", "0", "true", "yes", "on", "11"]) expect(parseSuiteUnsandboxed(v)).toBe(false);
});

test("stored per project: unset is off, '1' is on for that project only, cleared is off", async () => {
  const read = await boot(
    Effect.gen(function* () {
      const before = (yield* readTestSettings("p1")).suiteUnsandboxed;
      yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, "p1"), suiteUnsandboxedValue(true));
      const on = (yield* readTestSettings("p1")).suiteUnsandboxed;
      const other = (yield* readTestSettings("p2")).suiteUnsandboxed;
      yield* Settings.set(projectKey(BOARD_SUITE_UNSANDBOXED_KEY_PREFIX, "p1"), suiteUnsandboxedValue(false));
      const off = (yield* readTestSettings("p1")).suiteUnsandboxed;
      return { before, on, other, off };
    }),
  );
  expect(read).toEqual({ before: false, on: true, other: false, off: false });
});

test("a remote non-owner may not touch the toggle (nor what the suite runs or where)", () => {
  expect(OWNER_ONLY_TEST_SETTINGS).toContain("suiteUnsandboxed");
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", suiteUnsandboxed: true })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", suiteUnsandboxed: false })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", e2eCommand: "x" })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", appStartCommand: "x" })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", projectFolder: "x" })).toBe(true);
  expect(touchesOwnerOnlyTestSettings({ projectId: "p", timeoutMin: 5, appUrl: "http://x" })).toBe(false);
});

test("the drawer says what is missing, and notices a command set since", () => {
  expect(setUpE2eMissingCopy({ e2eCommand: "", projectFolder: "" })).toBe(
    "No e2e.config.{ts,mts,js,mjs} in the worktree root, and no E2E command in the board's Tests settings.",
  );
  expect(setUpE2eMissingCopy({ e2eCommand: "", projectFolder: "apps/web" })).toContain("in apps/web,");
  expect(setUpE2eMissingCopy({ e2eCommand: "node scripts/board-e2e.mjs", projectFolder: "" })).toContain("is set now");
});
