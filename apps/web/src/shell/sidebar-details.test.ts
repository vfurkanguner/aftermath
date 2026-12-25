import type { Thread } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  activityLamp,
  activityOf,
  activityText,
  chatHoverText,
  longAgo,
  needsYouChats,
  nextNeedsYou,
  shortAgo,
} from "./sidebar-details";

const NOW = Date.parse("2026-12-12T12:00:00Z");
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const MIN = 60_000;

const thread = (over: Partial<Thread> = {}): Thread =>
  ({
    id: "t1",
    projectId: "p1",
    title: "Fix the login",
    agent: "claude",
    model: "opus",
    permissionMode: "default",
    status: "idle",
    accountId: "a1",
    sandbox: "on",
    createdAt: ago(10 * MIN),
    updatedAt: ago(5 * MIN),
    parentThreadId: null,
    hidden: false,
    ...over,
  }) as Thread;

test("shortAgo steps from now to minutes, hours, days, weeks, then the date", () => {
  expect(shortAgo(ago(10_000), NOW)).toBe("now");
  expect(shortAgo(ago(5 * MIN), NOW)).toBe("5m");
  expect(shortAgo(ago(3 * 60 * MIN), NOW)).toBe("3h");
  expect(shortAgo(ago(2 * 24 * 60 * MIN), NOW)).toBe("2d");
  expect(shortAgo(ago(15 * 24 * 60 * MIN), NOW)).toBe("2w");
  expect(shortAgo("2026-03-04T12:00:00Z", NOW)).toBe("Mar 4");
  expect(shortAgo("2025-03-04T12:00:00Z", NOW)).toBe("Mar 2025");
  expect(shortAgo("not a date", NOW)).toBe("");
  // A clock a little ahead never shows a negative time.
  expect(shortAgo(new Date(NOW + 5000).toISOString(), NOW)).toBe("now");
});

test("longAgo says the same in words", () => {
  expect(longAgo(ago(1000), NOW)).toBe("just now");
  expect(longAgo(ago(5 * MIN), NOW)).toBe("5 min ago");
  expect(longAgo(ago(2 * 60 * MIN), NOW)).toBe("2 h ago");
  expect(longAgo(ago(3 * 24 * 60 * MIN), NOW)).toBe("3 d ago");
});

test("the hover line names the title, status, agent, account and time", () => {
  expect(chatHoverText(thread(), NOW)).toBe("Fix the login · Claude (opus) · 5 min ago");
  expect(chatHoverText(thread({ status: "awaiting-approval" }), NOW, "Work")).toBe(
    "Fix the login · Waiting for you · Claude (opus) · on Work · 5 min ago",
  );
  expect(chatHoverText(thread({ status: "running", model: "" }), NOW)).toBe("Fix the login · Running · Claude · 5 min ago");
});

test("activity counts shown threads only, and the lamp puts needs-you first", () => {
  const a = activityOf([
    thread({ status: "running" }),
    thread({ status: "running" }),
    thread({ status: "awaiting-approval" }),
    thread({ status: "running", hidden: true }),
    thread(),
  ]);
  expect(a).toEqual({ running: 2, needsYou: 1 });
  expect(activityLamp(a)).toBe("needs-you");
  expect(activityLamp({ running: 1, needsYou: 0 })).toBe("running");
  expect(activityLamp({ running: 0, needsYou: 0 })).toBe("idle");
  expect(activityText(a)).toBe("2 running, 1 waiting for you");
  expect(activityText({ running: 0, needsYou: 0 })).toBe("");
});

test("Needs you walks every project's waiting threads in order, wrapping around", () => {
  const chats = needsYouChats([
    { threads: [thread({ id: "a", status: "awaiting-approval" }), thread({ id: "b" })] },
    { threads: [thread({ id: "c", status: "awaiting-approval" }), thread({ id: "d", status: "awaiting-approval", hidden: true })] },
  ]);
  expect(chats.map((t) => t.id)).toEqual(["a", "c"]);
  expect(nextNeedsYou(chats, null)?.id).toBe("a");
  expect(nextNeedsYou(chats, "a")?.id).toBe("c");
  expect(nextNeedsYou(chats, "c")?.id).toBe("a");
  expect(nextNeedsYou(chats, "elsewhere")?.id).toBe("a");
  expect(nextNeedsYou([], "a")).toBeUndefined();
});
