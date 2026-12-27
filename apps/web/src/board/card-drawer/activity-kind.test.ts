import { describe, expect, test } from "vite-plus/test";
import { activityActor, activityStep, BURST_GAP_MS, burstLabel, newestFirst, timelineItems } from "./activity-kind";

const step = (text: string) => {
  const { kind, icon, tone } = activityStep(text);
  return { kind, icon, tone };
};

describe("activityStep: each kind of line gets its icon and its tone (UI 15)", () => {
  test.each([
    ["Created in To do by Claude (thread “x”)", "created", "add", "neutral"],
    ["Moved to Review by Claude", "moved", "review", "neutral"],
    ["Moved to Code Review by Claude (card “p”)", "moved", "review", "neutral"],
    ["Moved to In progress", "run", "inProgress", "running"],
    ["Started by the dispatcher", "run", "play", "running"],
    ["Resumed now by Claude for the owner (thread “Limits back”)", "run", "play", "running"],
    ["Moved to Verify (review) by Claude", "moved", "review", "neutral"],
    ["Moved to Verify (e2e) by Claude", "moved", "test", "neutral"],
    ["Review approved → Test (e2e)", "review", "approve", "success"],
    ["Review approved → Verify (e2e)", "review", "approve", "success"],
    ["Review approved with 1 minor/nit finding → follow-up card", "review", "approve", "success"],
    ["Review requested changes → fix run 1/3", "review", "review", "warning"],
    ["Review requested changes: the totals drift", "review", "review", "warning"],
    ["Passed: 12 tests", "tests", "test", "success"],
    ["Tests passed", "tests", "test", "success"],
    ["Tests failed → fix run 1/3", "tests", "test", "danger"],
    ["Failed: 25 of 26 tests (whole suite).", "tests", "test", "danger"],
    ["Tests: the suite only (no test-writing turn)", "tests", "test", "neutral"],
    ["Merged as abc1234", "merge", "merge", "success"],
    ["Moved to Done by the owner", "merge", "done", "success"],
    ["Merge check failed: npx vp run -r typecheck (exit 2)", "merge", "merge", "danger"],
    ["Merge conflict → back to In progress", "merge", "merge", "warning"],
    ["Harness: pnpm test — the sandbox denied the check", "attention", "warning", "warning"],
    ["Agent reported a problem (sandbox: the sandbox blocked it): x", "attention", "warning", "warning"],
    ["Main is red at abc (nightly): waiting for main to go green", "attention", "warning", "warning"],
    ["Merge held: main is red (x) → waits, no round spent", "attention", "warning", "warning"],
    ["Gave up after 3 retries: API Error: Connection lost", "failure", "error", "danger"],
    ["Edited by Claude", "edit", "edit", "neutral"],
    ["Archived by the owner: it is not started or merged until the owner restores it.", "edit", "archive", "accent"],
    ["Stopped by Claude for the owner (thread “c”)", "run", "stop", "accent"],
    ["Something new the server says", "other", "history", "neutral"],
  ] as const)("%s", (text, kind, icon, tone) => {
    expect(step(text)).toEqual({ kind, icon, tone });
  });

  test("a neutral line takes its actor's tone: the owner's accent, the steward's info; a verdict keeps its own", () => {
    expect(activityStep("Moved to Review by the owner").tone).toBe("accent");
    expect(activityStep("Moved to Review by the pipeline").tone).toBe("info");
    expect(activityStep("Plan approved automatically: 3 cards").tone).toBe("success");
    expect(activityStep("Started by the dispatcher").tone).toBe("running");
  });

  test("activityActor reads who did it", () => {
    expect(activityActor("Moved to Review by the owner")).toBe("owner");
    expect(activityActor("Started by the dispatcher")).toBe("automatic");
    expect(activityActor("Review ended without a verdict → retried automatically")).toBe("automatic");
    expect(activityActor("Edited by Claude")).toBe("agent");
    expect(activityActor("Merged as abc")).toBeNull();
  });

  test("a line that waits for the owner is a gate, not the owner's action (UI 15 review finding)", () => {
    // pipeline.ts RULE_FILE_LINE and MAIN_CONFLICT_STEWARD_NOT_STARTED_LINE, word for word.
    const ruleFiles = "Rule files changed → waiting for the owner";
    const notStarted = "Automatic run to resolve the main conflict did not start → waits for the owner";
    expect(activityStep(ruleFiles)).toEqual({ kind: "attention", icon: "important", tone: "warning", actor: "agent" });
    expect(activityStep(notStarted)).toEqual({ kind: "attention", icon: "warning", tone: "warning", actor: "automatic" });
    expect(activityActor(ruleFiles)).toBeNull();
    expect(activityActor("Harness error (x) → no round spent, waiting for the owner")).not.toBe("owner");
    expect(activityActor("Moved to Code Review by Claude for the owner (thread “c”); automatic rounds reset")).toBe("owner");
    expect(activityActor("Let through by the owner")).toBe("owner");
  });
});

describe("timelineItems: bursts fold, failures stand alone", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 12, 10, 0) + min * 60_000).toISOString();
  const line = (text: string, min: number) => ({ at: at(min), text });

  test("three or more lines of one kind and tone in a row fold into one burst", () => {
    const items = timelineItems([
      line("Created in To do", 0),
      line("Moved to Review by Claude", 1),
      line("Moved to Test by Claude", 2),
      line("Moved to Merge by Claude", 3),
      line("Merged as abc", 4),
    ]);
    expect(items.map((i) => (i.type === "line" ? i.entry.line.text : `burst:${i.entries.length}:${i.kind}:${i.icon}`))).toEqual([
      "Created in To do",
      "burst:3:moved:move",
      "Merged as abc",
    ]);
  });

  test("two in a row stay lines; a gap longer than the burst gap breaks a burst", () => {
    const gap = BURST_GAP_MS / 60_000 + 1;
    const items = timelineItems([
      line("Moved to Review by Claude", 0),
      line("Moved to Test by Claude", 1),
      line("Moved to Merge by Claude", 1 + gap),
    ]);
    expect(items.every((i) => i.type === "line")).toBe(true);
  });

  test("failures and warnings never fold", () => {
    const items = timelineItems([
      line("Tests failed → fix run 1/3", 0),
      line("Tests failed → fix run 2/3", 1),
      line("Tests failed → fix run 3/3", 2),
    ]);
    expect(items).toHaveLength(3);
  });

  test("newestFirst turns the timeline and each burst's lines newest first (UI v2)", () => {
    const items = newestFirst(
      timelineItems([
        line("Created in To do", 0),
        line("Moved to Review by Claude", 1),
        line("Moved to Test by Claude", 2),
        line("Moved to Merge by Claude", 3),
        line("Merged as abc", 4),
      ]),
    );
    expect(items.map((i) => (i.type === "line" ? i.entry.line.text : i.entries.map((e) => e.line.text).join(" | ")))).toEqual([
      "Merged as abc",
      "Moved to Merge by Claude | Moved to Test by Claude | Moved to Review by Claude",
      "Created in To do",
    ]);
  });

  test("burstLabel counts in words", () => {
    expect(burstLabel("moved", 3)).toBe("3 moves");
    expect(burstLabel("tests", 4)).toBe("4 test updates");
  });
});
