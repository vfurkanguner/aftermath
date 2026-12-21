import { AGENT_PRIORITY_REFUSED_COPY, type BoardCard, type BugProof, PRIORITY_AGING_MS } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  agedPriority,
  agentPriorityRefusal,
  agentTypeRefusal,
  TYPE_KEPT,
  BUG_PROOF_MISSING_COPY,
  BUG_RUN_ASK,
  bugApproveRefusal,
  bugProofNotInChangeCopy,
  CHORE_LIGHT_REASON,
  CHORE_RUN_NOTE,
  choreRisk,
  reviewChoreSection,
  defaultPriority,
  HARNESS_CARD_FIELDS,
  parseBugTestInput,
  parseStoredBugProof,
  PRIORITY_INVALID,
  priorityArg,
  reviewBugSection,
  runTypeSection,
  TYPE_UNSET_ASK,
  typeArg,
  urgentStallOf,
} from "./card-fields.js";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");

const proof: BugProof = {
  testFile: "src/a.test.ts",
  testName: "parses empty input",
  command: "vp test run src/a.test.ts",
  failedBefore: "1 failed",
  passedAfter: "1 passed",
  recordedAt: "2026-12-12T10:00:00.000Z",
};

describe("defaults", () => {
  test("owner and chat cards are Medium; follow-ups Low; a goal's card takes its goal's; asked wins", () => {
    expect(defaultPriority({ kind: null, parentPriority: null })).toBe("medium");
    expect(defaultPriority({ kind: "follow-up", parentPriority: null })).toBe("low");
    expect(defaultPriority({ kind: "follow-up", parentPriority: "high" })).toBe("low");
    expect(defaultPriority({ kind: null, parentPriority: "high" })).toBe("high");
    expect(defaultPriority({ kind: null, parentPriority: "high", asked: "none" })).toBe("none");
    expect(defaultPriority({ kind: "follow-up-batch", parentPriority: null })).toBe("low");
  });
  test("the harness's own cards are urgent bugs", () => {
    expect(HARNESS_CARD_FIELDS).toEqual({ priority: "urgent", cardType: "bug" });
  });
});

describe("aging", () => {
  test("one level up after the aging time, never to Urgent", () => {
    const old = NOW - PRIORITY_AGING_MS;
    expect(agedPriority("none", old, NOW)).toBe("low");
    expect(agedPriority("low", old, NOW)).toBe("medium");
    expect(agedPriority("medium", old, NOW)).toBe("high");
    expect(agedPriority("high", old, NOW)).toBe("high");
    expect(agedPriority("urgent", old, NOW)).toBe("urgent");
  });
  test("not yet waited long enough, or unknown: as it is", () => {
    expect(agedPriority("low", NOW - PRIORITY_AGING_MS + 1, NOW)).toBe("low");
    expect(agedPriority("low", null, NOW)).toBe("low");
  });
});

describe("tool arguments", () => {
  test("agents may set every priority but Urgent", () => {
    expect(agentPriorityRefusal("urgent")).toBe(AGENT_PRIORITY_REFUSED_COPY);
    for (const p of ["high", "medium", "low", "none", undefined] as const) expect(agentPriorityRefusal(p)).toBeNull();
  });
  test("priority and type arguments: absent, valid or refused", () => {
    expect(priorityArg(undefined)).toBeUndefined();
    expect(priorityArg("")).toBeUndefined();
    expect(priorityArg("high")).toBe("high");
    expect(priorityArg("p1")).toEqual({ refused: PRIORITY_INVALID });
    expect(typeArg("chore")).toBe("chore");
    expect(typeArg("epic")).toHaveProperty("refused");
  });
});

describe("agents and the type", () => {
  test("an agent fills an empty type; a set type (a bug above all) is not its to change", () => {
    expect(agentTypeRefusal(null, "feature")).toBeNull();
    expect(agentTypeRefusal("bug", "bug")).toBeNull();
    expect(agentTypeRefusal("bug", undefined)).toBeNull();
    expect(agentTypeRefusal("bug", "feature")).toBe(TYPE_KEPT);
    expect(agentTypeRefusal("bug", "chore")).toBe(TYPE_KEPT);
    expect(agentTypeRefusal("feature", "chore")).toBe(TYPE_KEPT);
  });
});

describe("the bug rule", () => {
  test("a bug's approve needs a recorded regression test in the card's change", () => {
    expect(bugApproveRefusal({ type: "bug", proof: null, changedPaths: ["src/a.ts"] })).toBe(BUG_PROOF_MISSING_COPY);
    expect(bugApproveRefusal({ type: "bug", proof, changedPaths: ["src/a.ts"] })).toBe(bugProofNotInChangeCopy("src/a.test.ts"));
    expect(bugApproveRefusal({ type: "bug", proof, changedPaths: ["src/a.ts", "src/a.test.ts"] })).toBeNull();
    expect(bugApproveRefusal({ type: "bug", proof: { ...proof, testFile: "./src/a.test.ts" }, changedPaths: ["src/a.test.ts"] })).toBeNull();
  });
  test("other types, or no type, are not held", () => {
    for (const type of ["feature", "chore", null] as const) {
      expect(bugApproveRefusal({ type, proof: null, changedPaths: [] })).toBeNull();
    }
  });
  test("the tool's input: every field required, trimmed, cut, the path normalised", () => {
    const parsed = parseBugTestInput(
      { testFile: " ./src/a.test.ts ", testName: "t", command: "c", failedBefore: "x".repeat(5000), passedAfter: "ok" },
      "2026-12-12T00:00:00.000Z",
    );
    expect("proof" in parsed).toBe(true);
    if (!("proof" in parsed)) return;
    expect(parsed.proof.testFile).toBe("src/a.test.ts");
    expect(parsed.proof.failedBefore.length).toBeLessThanOrEqual(1001);
    expect(parseBugTestInput({ testFile: "a", testName: "t", command: "c", failedBefore: "f" }, "now")).toEqual({
      refused: "passedAfter is required (text).",
    });
  });
  test("a stored proof reads back; a broken one is none", () => {
    expect(parseStoredBugProof(JSON.stringify(proof))).toEqual(proof);
    expect(parseStoredBugProof("{")).toBeNull();
    expect(parseStoredBugProof(JSON.stringify({ testFile: "a" }))).toBeNull();
    expect(parseStoredBugProof(null)).toBeNull();
  });
  test("the review prompt asks for changes without a proof, and quotes one as data", () => {
    const fence = (t: string) => `\`\`\`\n${t}\n\`\`\``;
    expect(reviewBugSection(null, fence)).toContain('Submit "changes"');
    const text = reviewBugSection(proof, fence);
    expect(text).toContain("src/a.test.ts");
    expect(text).toContain("```\n1 failed\n```");
  });
});

describe("chore and the risk policy", () => {
  test("a normal chore takes the light path; strict stays strict; other types unchanged", () => {
    const normal = { level: "normal", reasons: ["default: src/a.ts"], ownerApproval: false } as const;
    expect(choreRisk(normal, "chore")).toEqual({ level: "light", reasons: [CHORE_LIGHT_REASON, "default: src/a.ts"], ownerApproval: false });
    const strict = { level: "strict", reasons: ["auth: src/auth.ts"], ownerApproval: true } as const;
    expect(choreRisk(strict, "chore")).toBe(strict);
    expect(choreRisk(normal, "feature")).toBe(normal);
    expect(choreRisk(normal, null)).toBe(normal);
    // The review checks a chore's light path is earned; nothing for a feature or a strict chore.
    expect(reviewChoreSection("chore", choreRisk(normal, "chore"))).toContain("changes no behaviour");
    expect(reviewChoreSection("chore", strict)).toBeNull();
    expect(reviewChoreSection("feature", normal)).toBeNull();
  });
});

describe("run prompts", () => {
  test("no type: the agent is asked to infer it; a bug without proof: what done needs; a chore: its note", () => {
    expect(runTypeSection({ type: null, kind: null, bugProof: null })).toBe(TYPE_UNSET_ASK);
    expect(runTypeSection({ type: "bug", kind: null, bugProof: null })).toBe(BUG_RUN_ASK);
    expect(runTypeSection({ type: "bug", kind: null, bugProof: proof })).toBeNull();
    expect(runTypeSection({ type: "chore", kind: null, bugProof: null })).toBe(CHORE_RUN_NOTE);
    expect(runTypeSection({ type: "feature", kind: null, bugProof: null })).toBeNull();
    expect(runTypeSection({ type: null, kind: "follow-up-batch", bugProof: null })).toBeNull();
  });

  test("AFT-595: an untyped card's first run already says what a bug's done needs (the regression record)", () => {
    const ask = runTypeSection({ type: null, kind: null, bugProof: null })!;
    expect(ask).toContain("If it is a bug");
    expect(ask).toContain("board_record_bug_test");
    expect(ask).toContain("fails without your fix");
  });
});

describe("urgent stalls", () => {
  const card = (over: Partial<BoardCard>): BoardCard =>
    ({
      id: "c",
      projectId: "p",
      column: "todo",
      badge: null,
      waitingFor: null,
      todoWaiting: null,
      priority: "urgent",
      ...over,
    }) as BoardCard;
  test("an urgent card waiting in To do, or whose run waits, is stalled", () => {
    expect(urgentStallOf(card({ todoWaiting: { kind: "rate-limit", resetsAt: "x" } }))).toBe("Urgent: its account is rate limited");
    expect(urgentStallOf(card({ column: "in_progress", badge: "queued", waitingFor: "account-login" }))).toBe(
      "Urgent: its run waits for account login",
    );
  });
  test("not urgent, ready to start, running or needing the owner: not a stall", () => {
    expect(urgentStallOf(card({ priority: "high", todoWaiting: { kind: "login" } }))).toBeNull();
    expect(urgentStallOf(card({}))).toBeNull();
    expect(urgentStallOf(card({ column: "in_progress", badge: "running" }))).toBeNull();
    expect(urgentStallOf(card({ todoWaiting: { kind: "attention" } }))).toBeNull();
    // Auto-pull off is the owner's setting: setting a To do card Urgent there notifies nothing.
    expect(urgentStallOf(card({ todoWaiting: { kind: "auto-pull-off" } }))).toBeNull();
  });
});
