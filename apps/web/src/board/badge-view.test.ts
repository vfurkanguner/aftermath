import { CardBadge, waitingForTestSlotCopy } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import {
  BADGE_LAMP,
  badgeText,
  clockTime,
  failedTone,
  READY_AUTO_PULL_OFF,
  readyWhileAutoPullOff,
  resumable,
  retryText,
  START_READY,
  toBadge,
  todoWaitingText,
  wholeSuiteWaitingText,
} from "./badge-view";

const text = (badge: Parameters<typeof badgeText>[0]["badge"], over: Partial<Parameters<typeof badgeText>[0]> = {}) =>
  badgeText({ badge, queuePosition: null, liveKind: null, testing: false, ...over });

describe("badge-view: one mapping for the board card and the sidebar row", () => {
  // [badge, lamp, text]
  const rows: ReadonlyArray<[CardBadge, string, string]> = [
    ["starting", "queued", "Starting…"],
    ["queued", "queued", "Queued"],
    ["running", "running", "Running"],
    ["needs-approval", "needs-you", "Needs approval"],
    ["interrupted", "needs-you", "Interrupted"],
    ["failed", "failed", "Failed"],
    ["tests-failed", "failed", "Tests failed"],
    ["test-error", "failed", "Test error"],
    ["reviewing", "running", "Reviewing"],
    ["review-error", "failed", "Review error"],
    ["rounds-exhausted", "needs-you", "Rounds used up"],
    ["rule-file", "needs-you", "Rule files changed"],
    ["secret-found", "failed", "Secret found"],
    ["harness-error", "needs-you", "Harness error"],
    ["cancelled", "idle", "Cancelled"],
    ["main-conflict", "needs-you", "Conflicts with main"],
    ["needs-decision", "needs-you", "Needs your decision"],
  ];
  test("every badge has a row", () => {
    expect(rows.map((r) => r[0]).sort()).toEqual([...CardBadge.literals].sort());
  });
  test.each(rows)("%s", (badge, lamp, words) => {
    expect(BADGE_LAMP[badge]).toBe(lamp);
    expect(text(badge)).toBe(words);
  });
  test("variants", () => {
    expect(text("queued", { queuePosition: 2 })).toBe("Queued #2");
    expect(text("starting", { liveKind: "review" })).toBe("Reviewing…");
    expect(text("starting", { liveKind: "setup", testing: true })).toBe("Setting up e2e…");
    expect(text("starting", { liveKind: "test", testing: true })).toBe("Testing…");
    // Only a start has variants.
    expect(text("running", { liveKind: "review", testing: true })).toBe("Running");
  });
  test("failed tone", () => {
    expect(rows.filter(([b]) => failedTone(b)).map(([b]) => b)).toEqual([
      "failed",
      "tests-failed",
      "test-error",
      "review-error",
      "secret-found",
    ]);
    expect(failedTone(null)).toBe(false);
  });
  test("the board's actions", () => {
    expect(resumable("in_progress", "interrupted")).toBe(true);
    expect(resumable("in_progress", "running")).toBe(false);
    expect(resumable("test", "test-error")).toBe(true);
    expect(resumable("test", null)).toBe(true);
    expect(resumable("review", "review-error")).toBe(false);
    // C0 §3: a secret's card resumes in In progress; a rule file waits in Review for the owner.
    expect(resumable("in_progress", "secret-found")).toBe(true);
    expect(resumable("review", "rule-file")).toBe(false);
  });
  test("toBadge", () => {
    expect(toBadge("reviewing")).toBe("reviewing");
    expect(toBadge("nope")).toBeNull();
    expect(toBadge(null)).toBeNull();
    expect(toBadge(undefined)).toBeNull();
  });
});

describe("todoWaitingText: why a Todo card waits", () => {
  const a = { id: "a", title: "A", done: false };
  test("one dependency, not Done yet", () => {
    expect(todoWaitingText({ kind: "dependency", on: [a] })).toBe("Waiting on A");
  });
  test("a follow-up card moved into To do: collected weekly", () => {
    expect(todoWaitingText({ kind: "follow-up" })).toBe("Follow-up: collected weekly");
  });
  test("one dependency, Done but its code not found", () => {
    expect(todoWaitingText({ kind: "dependency", on: [{ ...a, done: true }] })).toBe(
      "Waiting on A — not found in this card's branch",
    );
  });
  test("several dependencies", () => {
    const on = [a, { id: "b", title: "B", done: true }, { id: "c", title: "C", done: false }];
    expect(todoWaitingText({ kind: "dependency", on })).toBe("Waiting on A and 2 more (1 done, not merged)");
  });
  test("several dependencies, none Done", () => {
    const on = [a, { id: "b", title: "B", done: false }];
    expect(todoWaitingText({ kind: "dependency", on })).toBe("Waiting on A and 1 more");
  });
  test("rate limit, as local HH:MM", () => {
    const resetsAt = new Date(2026, 11, 5, 9, 7).toISOString();
    expect(todoWaitingText({ kind: "rate-limit", resetsAt })).toBe("Rate limit until 09:07");
  });
  test("login and depth", () => {
    expect(todoWaitingText({ kind: "login" })).toBe("Account needs login");
    expect(todoWaitingText({ kind: "depth" })).toBe("Too deep: created by a nested agent");
  });
  test("attention, auto-pull off and nothing show no line", () => {
    expect(todoWaitingText({ kind: "attention" })).toBeNull();
    expect(todoWaitingText({ kind: "auto-pull-off" })).toBeNull();
    expect(todoWaitingText(null)).toBeNull();
  });
  // AFT-564: a Todo card whose dependencies are all met while auto-pull is off offers its start.
  test("ready while auto-pull is off: the hint and its Start, only on a ready Todo card", () => {
    expect(readyWhileAutoPullOff("todo", { kind: "auto-pull-off", ready: true })).toBe(true);
    expect(readyWhileAutoPullOff("todo", { kind: "auto-pull-off" })).toBe(false);
    expect(readyWhileAutoPullOff("backlog", { kind: "auto-pull-off", ready: true })).toBe(false);
    expect(readyWhileAutoPullOff("todo", { kind: "dependency", on: [] })).toBe(false);
    expect(readyWhileAutoPullOff("todo", null)).toBe(false);
    expect(`${READY_AUTO_PULL_OFF} ${START_READY}`).toBe("Ready, auto-pull is off: Start");
    // The status line stays quiet: the hint sits in the card's actions.
    expect(todoWaitingText({ kind: "auto-pull-off", ready: true })).toBeNull();
  });
});

describe("retryText: a failed run's retry waiting (C1 §2)", () => {
  test("Retrying at HH:MM, local time", () => {
    const at = "2026-12-05T21:07:00.000Z";
    expect(retryText("retry", at)).toBe(`Retrying at ${clockTime(at)}`);
    expect(retryText("retry", at)).toMatch(/^Retrying at \d\d:\d\d$/);
  });
  test("C1 §3: a rate-limited account: Rate limit until HH:MM", () => {
    const at = "2026-12-05T21:41:00.000Z";
    expect(retryText("rate-limit", at)).toBe(`Rate limit until ${clockTime(at)}`);
  });
  test("nothing for any other wait, or with no time", () => {
    expect(retryText("account-login", "2026-12-05T21:07:00.000Z")).toBeNull();
    expect(retryText("retry", null)).toBeNull();
    expect(retryText("rate-limit", null)).toBeNull();
    expect(retryText(null, null)).toBeNull();
  });
});

describe("a waiting whole-suite run (follow-ups G)", () => {
  test("while another run holds the slot: waiting for the whole-suite slot", () => {
    expect(wholeSuiteWaitingText(1, 3)).toEqual({ kind: "whole-suite", text: "Waiting for the whole-suite slot (1 running)" });
  });
  test("with the slot free (0 running) it waits for a test slot, never 'the whole-suite slot (0 running)'", () => {
    const w = wholeSuiteWaitingText(0, 3);
    expect(w.kind).toBe("test-run");
    expect(w.text).toBe(waitingForTestSlotCopy(3));
    expect(w.text).not.toContain("whole-suite");
  });
});
