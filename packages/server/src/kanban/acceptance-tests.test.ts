import { ACCEPTANCE_TESTS_MAX, ACCEPTANCE_TOOL_NAME, BOARD_TOOL_NAMES, CARD_TYPE_HEADING } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  ACCEPTANCE_NOT_FOR_TYPE,
  ACCEPTANCE_TESTS_INVALID,
  ACCEPTANCE_TYPE_UNSET,
  acceptanceLine,
  acceptanceTypeRefusal,
  acceptanceWait,
  approvedAcceptance,
  parseAcceptanceInput,
  parseStoredAcceptance,
  reviewAcceptanceSection,
  runAcceptanceSection,
} from "./card-fields.js";
import { joinSections } from "./hand-in-checks.js";
import { completedRunPlace } from "./owner-decision.js";

/*
 * AFT-609 acceptance tests first: a feature card (and a bug's reproduction) records its acceptance
 * tests before the code change; the card shows them; the owner's gate holds the run for their OK;
 * the review checks the change against them.
 */

const NOW = "2026-12-19T10:00:00.000Z";
const LOGIN = { file: "./e2e/login.spec.ts", name: "signs in with a magic link", kind: "e2e", checks: "the inbox link lands on the board" };
const KEEP = { file: "e2e/login.spec.ts", name: "old sessions stay signed in", kind: "e2e", checks: "a session from before the change still works" };
const fence = (text: string) => `\`\`\`\n${text}\n\`\`\``;

const recorded = () => {
  const parsed = parseAcceptanceInput({ tests: JSON.stringify([LOGIN, KEEP]) }, NOW);
  if (!("acceptance" in parsed)) throw new Error(parsed.refused);
  return parsed.acceptance;
};

describe("recording", () => {
  test("the tool is a board tool", () => {
    expect(BOARD_TOOL_NAMES).toContain(ACCEPTANCE_TOOL_NAME);
  });

  test("JSON text or an array: each test's path normalised, not approved yet", () => {
    const a = recorded();
    expect(a.tests).toEqual([{ ...LOGIN, file: "e2e/login.spec.ts" }, KEEP]);
    expect(a.recordedAt).toBe(NOW);
    expect(a.approvedAt).toBeNull();
    const asArray = parseAcceptanceInput({ tests: [LOGIN] }, NOW);
    expect("acceptance" in asArray && asArray.acceptance.tests.length).toBe(1);
  });

  test("refuses empty, too many, unknown kinds, missing fields and bad JSON", () => {
    for (const tests of [
      [],
      "[",
      "not json",
      [{ ...LOGIN, kind: "vibes" }],
      [{ ...LOGIN, checks: " " }],
      [{ name: "x", kind: "e2e", checks: "y" }],
      Array.from({ length: ACCEPTANCE_TESTS_MAX + 1 }, () => LOGIN),
      undefined,
    ]) {
      expect(parseAcceptanceInput({ tests }, NOW)).toEqual({ refused: ACCEPTANCE_TESTS_INVALID });
    }
  });

  test("feature and bug cards record them; a chore or an untyped card is refused", () => {
    expect(acceptanceTypeRefusal("feature")).toBeNull();
    expect(acceptanceTypeRefusal("bug")).toBeNull();
    expect(acceptanceTypeRefusal("chore")).toBe(ACCEPTANCE_NOT_FOR_TYPE);
    expect(acceptanceTypeRefusal(null)).toBe(ACCEPTANCE_TYPE_UNSET);
  });

  test("stored round trip, and anything else reads as none", () => {
    const a = recorded();
    expect(parseStoredAcceptance(JSON.stringify(a))).toEqual(a);
    const ok = approvedAcceptance(a, NOW);
    expect(parseStoredAcceptance(JSON.stringify(ok))?.approvedAt).toBe(NOW);
    for (const bad of [null, undefined, "", "{", "{}", '{"tests":[],"recordedAt":"x"}', '{"tests":[{"file":"a"}],"recordedAt":"x"}']) {
      expect(parseStoredAcceptance(bad)).toBeNull();
    }
  });

  test("the activity line names the tests on one line", () => {
    expect(acceptanceLine(recorded())).toBe("Acceptance tests recorded (2): signs in with a magic link; old sessions stay signed in");
  });
});

describe("the owner's gate", () => {
  const base = { type: "feature" as const, kind: null, gate: true };

  test("with the gate on, a run waits until the owner approved the tests (none recorded included)", () => {
    expect(acceptanceWait({ ...base, acceptance: null })).toMatch(/recorded none/);
    expect(acceptanceWait({ ...base, acceptance: recorded() })).toMatch(/^Approve the 2 acceptance tests/);
    expect(acceptanceWait({ ...base, acceptance: approvedAcceptance(recorded(), NOW) })).toBeNull();
  });

  test("gate off, a chore, the weekly batch or a goal never wait", () => {
    expect(acceptanceWait({ ...base, gate: false, acceptance: null })).toBeNull();
    expect(acceptanceWait({ ...base, type: "chore", acceptance: null })).toBeNull();
    expect(acceptanceWait({ ...base, kind: "follow-up-batch", acceptance: null })).toBeNull();
    expect(acceptanceWait({ ...base, kind: "goal", acceptance: null })).toBeNull();
  });

  test("the wait stops the completed run in In progress for the owner, not in Review", () => {
    const asked = acceptanceWait({ ...base, acceptance: recorded() });
    expect(completedRunPlace({ kind: "first", asked, noChange: false, lastMessage: null })).toEqual({ kind: "decision", message: asked });
    // Once approved, the same run goes to Review.
    const none = acceptanceWait({ ...base, acceptance: approvedAcceptance(recorded(), NOW) });
    expect(completedRunPlace({ kind: "first", asked: none, noChange: false, lastMessage: null })).toEqual({ kind: "review" });
  });

  test("a new record needs a new OK", () => {
    const again = parseAcceptanceInput({ tests: [LOGIN] }, NOW);
    expect("acceptance" in again && again.acceptance.approvedAt).toBeNull();
  });
});

describe("run prompts", () => {
  test("a feature with none recorded is asked to write them first, before product code", () => {
    const s = runAcceptanceSection({ type: "feature", kind: null, gate: false, acceptance: null })!;
    expect(s).toMatch(/^Acceptance tests first/);
    expect(s).toContain(ACCEPTANCE_TOOL_NAME);
    expect(s).toContain("before you change product code");
    expect(s).not.toMatch(/owner's OK/);
  });

  test("a bug's are its reproduction", () => {
    expect(runAcceptanceSection({ type: "bug", kind: null, gate: false, acceptance: null })).toContain("reproduce the bug");
  });

  test("with the gate on: commit the tests alone and stop; then wait; then go on once approved", () => {
    expect(runAcceptanceSection({ type: "feature", kind: null, gate: true, acceptance: null })).toContain("end your turn");
    expect(runAcceptanceSection({ type: "feature", kind: null, gate: true, acceptance: recorded() })).toContain("Do not change product code yet");
    const approved = runAcceptanceSection({ type: "feature", kind: null, gate: true, acceptance: approvedAcceptance(recorded(), NOW) })!;
    expect(approved).toMatch(/the owner approved 2/);
    expect(approved).toContain("signs in with a magic link");
  });

  test("a chore or an untyped card gets no section", () => {
    expect(runAcceptanceSection({ type: "chore", kind: null, gate: true, acceptance: null })).toBeNull();
    expect(runAcceptanceSection({ type: null, kind: null, gate: true, acceptance: null })).toBeNull();
  });

  test("the heading the scripted agent strips stays the type's", () => {
    expect(CARD_TYPE_HEADING).toBe("Card type:");
  });
});

describe("review prompt", () => {
  test("names each recorded test, fenced as data, and asks the change be checked against them", () => {
    const s = reviewAcceptanceSection({ type: "feature", kind: null, acceptance: recorded(), fence })!;
    expect(s).toContain("Check the change against them");
    expect(s).toContain("1. [e2e] e2e/login.spec.ts — signs in with a magic link");
    expect(s).toContain("checks: a session from before the change still works");
    expect(s).toContain("```");
    expect(reviewAcceptanceSection({ type: "feature", kind: null, acceptance: approvedAcceptance(recorded(), NOW), fence })).toContain(
      "(approved by the owner)",
    );
  });

  test("none recorded: the review asks for tests that check the result as a user would", () => {
    expect(reviewAcceptanceSection({ type: "feature", kind: null, acceptance: null, fence })).toMatch(/recorded no acceptance tests/);
  });

  test("a chore has no acceptance section; sections join as paragraphs", () => {
    expect(reviewAcceptanceSection({ type: "chore", kind: null, acceptance: null, fence })).toBeNull();
    expect(joinSections(null, null)).toBeNull();
    expect(joinSections("a", null, "b")).toBe("a\n\nb");
  });
});
