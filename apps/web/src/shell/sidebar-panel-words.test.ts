import type { Thread } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  allProjectsText,
  chatActivity,
  fiveHourText,
  headerGitText,
  inProgressCount,
  inProgressText,
  recentChats,
  runningChats,
  runningSubline,
} from "./sidebar-panel-words";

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

test("chatActivity reads the newest running subagent's task, else waiting, else Working", () => {
  const sub = (id: string, description: string, state: "running" | "done") => ({ id, description, state });
  expect(chatActivity(thread({ status: "running", subagents: [sub("s1", "Explore: lane drop handler", "running")] }))).toBe(
    "Explore: lane drop handler",
  );
  expect(
    chatActivity(thread({ status: "running", subagents: [sub("s1", "Old", "running"), sub("s2", "Newest", "running"), sub("s3", "Gone", "done")] })),
  ).toBe("Newest");
  expect(chatActivity(thread({ status: "running", subagents: [sub("s1", "Done", "done")] }))).toBe("Working");
  expect(chatActivity(thread({ status: "running" }))).toBe("Working");
  expect(chatActivity(thread({ status: "awaiting-approval" }))).toBe("Waiting for you");
});

test("runningSubline puts the project first only in All projects", () => {
  const t = thread({ status: "running" });
  expect(runningSubline(t, null)).toBe("Working");
  expect(runningSubline(t, "aftermath")).toBe("aftermath · Working");
});

test("allProjectsText counts projects and running chats", () => {
  expect(allProjectsText(3, 4)).toBe("3 projects · 4 running");
  expect(allProjectsText(1, 0)).toBe("1 project");
});

test("recentChats keeps one project's order and merges several: pinned first, then newest", () => {
  const a = thread({ id: "a", updatedAt: "2026-12-12T09:00:00Z" });
  const b = thread({ id: "b", updatedAt: "2026-12-12T12:00:00Z" });
  const c = thread({ id: "c", projectId: "p2", updatedAt: "2026-12-12T08:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" });
  expect(recentChats([{ threads: [a, b] }]).map((t) => t.id)).toEqual(["a", "b"]);
  expect(recentChats([{ threads: [a, b] }, { threads: [c] }]).map((t) => t.id)).toEqual(["c", "b", "a"]);
});
