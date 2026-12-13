import type { Thread } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { fiveHourText, headerGitText, inProgressCount, inProgressText, runningChats } from "./sidebar-panel-words";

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
    createdAt: "2026-12-12T10:00:00Z",
    updatedAt: "2026-12-12T11:00:00Z",
    parentThreadId: null,
    hidden: false,
    ...over,
  }) as Thread;

const card = (id: string, column: string) => ({ id, title: id, column, attention: null }) as NonNullable<Thread["card"]>;

test("inProgressCount counts each In progress card once, from its chats", () => {
  const threads = [
    thread({ id: "a", card: card("c1", "in_progress") }),
    // The same card's review chat: still one card.
    thread({ id: "b", card: card("c1", "in_progress") }),
    thread({ id: "c", card: card("c2", "in_progress") }),
    thread({ id: "d", card: card("c3", "review") }),
    thread({ id: "e" }),
  ];
  expect(inProgressCount(threads)).toBe(2);
  expect(inProgressCount([])).toBe(0);
});

test("inProgressText reads N in progress, and nothing at zero", () => {
  expect(inProgressText(3)).toBe("3 in progress");
  expect(inProgressText(0)).toBe("");
});

test("runningChats holds running and waiting chats across projects, waiting first, newest first", () => {
  const projects = [
    {
      threads: [
        thread({ id: "run-old", status: "running", updatedAt: "2026-12-12T09:00:00Z" }),
        thread({ id: "idle", status: "idle" }),
        thread({ id: "hidden", status: "running", hidden: true }),
      ],
    },
    {
      threads: [
        thread({ id: "run-new", projectId: "p2", status: "running", updatedAt: "2026-12-12T11:30:00Z" }),
        thread({ id: "waits", projectId: "p2", status: "awaiting-approval", updatedAt: "2026-12-12T08:00:00Z" }),
      ],
    },
  ];
  expect(runningChats(projects).map((t) => t.id)).toEqual(["waits", "run-new", "run-old"]);
  expect(runningChats([])).toEqual([]);
});

test("headerGitText reads branch, ahead/behind arrows and whether the checkout is clean", () => {
  expect(headerGitText({ branch: "main", ahead: 2, behind: 0, dirty: 3 })).toBe("main ↑2 · uncommitted");
  expect(headerGitText({ branch: "main", ahead: 0, behind: 1, dirty: 0 })).toBe("main ↓1 · clean");
  expect(headerGitText({ branch: "dev", ahead: 1, behind: 4, dirty: 0 })).toBe("dev ↑1 ↓4 · clean");
  expect(headerGitText(null)).toBeNull();
});

test("fiveHourText shows the share used, or a dash before any reading", () => {
  expect(fiveHourText(58)).toBe("42% used");
  expect(fiveHourText(100)).toBe("0% used");
  expect(fiveHourText(null)).toBe("—");
});
