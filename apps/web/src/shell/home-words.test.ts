import type { Thread } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { recentChats, statusPillText, terminalRowText } from "./home-words";

const NOW = Date.parse("2026-12-13T12:00:00Z");
const ago = (min: number): string => new Date(NOW - min * 60_000).toISOString();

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
    createdAt: ago(60),
    updatedAt: ago(5),
    parentThreadId: null,
    hidden: false,
    ...over,
  }) as Thread;

test("statusPillText counts agents at work and chats that need the owner", () => {
  expect(statusPillText(3, 2)).toBe("3 agents at work · 2 need you");
  expect(statusPillText(1, 1)).toBe("1 agent at work · 1 needs you");
  expect(statusPillText(2, 0)).toBe("2 agents at work");
  expect(statusPillText(0, 2)).toBe("2 need you");
  expect(statusPillText(0, 0)).toBeNull();
});

test("terminalRowText says how many terminal sessions there are, none: no row", () => {
  expect(terminalRowText(1)).toBe("1 session from your terminal");
  expect(terminalRowText(4)).toBe("4 sessions from your terminal");
  expect(terminalRowText(0)).toBeNull();
});

test("recentChats takes the newest root chats across projects, with their project's name", () => {
  const projects = [
    {
      project: { name: "aftermath" },
      threads: [
        thread({ id: "old", updatedAt: ago(300) }),
        thread({ id: "new", updatedAt: ago(1) }),
        thread({ id: "hidden", updatedAt: ago(0), hidden: true }),
        thread({ id: "child", updatedAt: ago(0), parentThreadId: "new" }),
        thread({ id: "unattended", updatedAt: ago(0), unattended: true }),
        thread({ id: "card", updatedAt: ago(0), card: { id: "c1" } as Thread["card"] }),
      ],
    },
    { project: { name: "site" }, threads: [thread({ id: "mid", projectId: "p2", updatedAt: ago(30) }), thread({ id: "older", updatedAt: ago(500) })] },
  ];
  const picked = recentChats(projects);
  expect(picked.map((r) => r.thread.id)).toEqual(["new", "mid", "old"]);
  expect(picked.map((r) => r.projectName)).toEqual(["aftermath", "site", "aftermath"]);
  expect(recentChats(projects, 1).map((r) => r.thread.id)).toEqual(["new"]);
  expect(recentChats([])).toEqual([]);
});
