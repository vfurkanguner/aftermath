import type { Thread } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import {
  allProjectsText,
  boardCountsFromThreads,
  boardCountsText,
  boardSummaryText,
  boardMenuRows,
  splitArchivedBoards,
  chatActivity,
  fiveHourText,
  headerGitText,
  inProgressCount,
  inProgressText,
  pinnedCount,
  splitPinned,
  chatRecentItem,
  holdOrder,
  type RecentItem,
  recentChats,
  recentOrder,
  runningChats,
  reviewsWaiting,
  runningSubline,
  scheduledRecentItem,
  selectedBoardId,
  shortUntil,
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

test("recentChats keeps one project's order and joins several in the workspace's order", () => {
  const a = thread({ id: "a", updatedAt: "2026-12-12T09:00:00Z" });
  const b = thread({ id: "b", updatedAt: "2026-12-12T12:00:00Z" });
  const c = thread({ id: "c", projectId: "p2", updatedAt: "2026-12-12T08:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" });
  expect(recentChats([{ threads: [a, b] }]).map((t) => t.id)).toEqual(["a", "b"]);
  expect(recentChats([{ threads: [a, b] }, { threads: [c] }]).map((t) => t.id)).toEqual(["a", "b", "c"]);
});

test("the panel lists every project of the workspace (no rail pick): Recents joins them all", () => {
  const a = thread({ id: "a", projectId: "p1" });
  const b = thread({ id: "b", projectId: "p2" });
  const c = thread({ id: "c", projectId: "p3" });
  expect(recentChats([{ threads: [a] }, { threads: [b] }, { threads: [c] }]).map((t) => t.projectId)).toEqual(["p1", "p2", "p3"]);
});

test("splitPinned: pinned top-level chats and their card chats go to Pinned; a card chat's own pin is ignored", () => {
  const pin = thread({ id: "pin", pinnedAt: "2026-12-01T00:00:00Z" });
  const child = thread({ id: "child", parentThreadId: "pin" });
  const plain = thread({ id: "plain" });
  const pinnedChild = thread({ id: "pchild", parentThreadId: "plain", pinnedAt: "2026-12-01T00:00:00Z" });
  // A parent that is not in the list: its child is a root, and its own pin counts.
  const orphan = thread({ id: "orphan", parentThreadId: "gone", pinnedAt: "2026-12-01T00:00:00Z" });
  const { pinned, recent } = splitPinned([pin, child, plain, pinnedChild, orphan]);
  expect(pinned.map((t) => t.id)).toEqual(["pin", "child", "orphan"]);
  expect(recent.map((t) => t.id)).toEqual(["plain", "pchild"]);
  expect(pinnedCount(pinned)).toBe(2);
  expect(splitPinned([plain]).pinned).toEqual([]);
});

const item = (id: string, at: number): RecentItem => ({ id, at });

test("recentOrder: every chat by its newest activity, running or not", () => {
  const items = [item("old", 1), item("mid", 5), item("new", 9), item("newer", 12)];
  expect(recentOrder(items)).toEqual(["newer", "new", "mid", "old"]);
  expect(recentOrder([])).toEqual([]);
});

test("recentOrder keeps the input's order for equal times", () => {
  expect(recentOrder([item("b", 5), item("a", 5), item("c", 7)])).toEqual(["c", "b", "a"]);
});

test("Recents mixes projects newest first, a running chat in its time's place, pinned ones apart", () => {
  const t = (id: string, projectId: string, updatedAt: string, over: Partial<Thread> = {}) =>
    thread({ id, projectId, updatedAt, ...over });
  const projects = [
    { threads: [t("a-old", "p1", "2026-12-10T09:00:00Z"), t("a-pin", "p1", "2026-12-12T09:00:00Z", { pinnedAt: "2026-12-01T00:00:00Z" })] },
    { threads: [t("b-run", "p2", "2026-12-12T10:00:00Z", { status: "running" }), t("b-new", "p2", "2026-12-12T11:00:00Z")] },
    { threads: [t("c-failed", "p3", "2026-12-11T09:00:00Z", { lastTurnErrored: true })] },
  ];
  const { pinned, recent } = splitPinned(recentChats(projects));
  expect(pinned.map((x) => x.id)).toEqual(["a-pin"]);
  expect(pinnedCount(pinned)).toBe(1);
  expect(recentOrder(recent.map((x) => chatRecentItem(x, [])))).toEqual(["b-new", "b-run", "c-failed", "a-old"]);
});

test("Pinned groups its chats with their card chats, newest first, and counts top-level chats only", () => {
  const pinA = thread({ id: "pinA", updatedAt: "2026-12-10T09:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" });
  const cardOfA = thread({ id: "cardA", parentThreadId: "pinA", updatedAt: "2026-12-12T12:00:00Z" });
  const pinB = thread({ id: "pinB", projectId: "p2", updatedAt: "2026-12-11T09:00:00Z", pinnedAt: "2026-12-02T00:00:00Z" });
  const plain = thread({ id: "plain", updatedAt: "2026-12-12T13:00:00Z" });
  const { pinned, recent } = splitPinned([pinA, cardOfA, pinB, plain]);
  expect(pinned.map((x) => x.id)).toEqual(["pinA", "cardA", "pinB"]);
  expect(recent.map((x) => x.id)).toEqual(["plain"]);
  expect(pinnedCount(pinned)).toBe(2);
  // pinA's card chat ran last: pinA comes before pinB.
  expect(recentOrder([chatRecentItem(pinA, [cardOfA]), chatRecentItem(pinB, [])])).toEqual(["pinA", "pinB"]);
});

test("chatRecentItem: at the newest activity of the chat and its card chats", () => {
  const root = thread({ id: "r", updatedAt: "2026-12-12T09:00:00Z", pinnedAt: "2026-12-01T00:00:00Z" });
  expect(chatRecentItem(root, [])).toEqual({ id: "r", at: Date.parse("2026-12-12T09:00:00Z") });
  const child = thread({ id: "c", parentThreadId: "r", updatedAt: "2026-12-12T10:00:00Z" });
  expect(chatRecentItem(root, [child]).at).toBe(Date.parse("2026-12-12T10:00:00Z"));
  const older = thread({ id: "o", parentThreadId: "r", updatedAt: "2026-12-12T08:00:00Z" });
  expect(chatRecentItem(root, [older]).at).toBe(Date.parse("2026-12-12T09:00:00Z"));
});

test("scheduledRecentItem places a task by its last run, else its last change", () => {
  expect(scheduledRecentItem({ id: "t", lastRunAt: 50, updatedAt: 10 })).toEqual({ id: "scheduled:t", at: 50 });
  expect(scheduledRecentItem({ id: "t", lastRunAt: null, updatedAt: 10 }).at).toBe(10);
});

test("holdOrder keeps shown rows in place, drops gone ones and puts new ones at their place", () => {
  expect(holdOrder(["a", "b", "c"], ["c", "a", "b"])).toEqual(["a", "b", "c"]);
  expect(holdOrder(["a", "b", "c"], ["c", "a"])).toEqual(["a", "c"]);
  expect(holdOrder(["a", "b"], ["n", "b", "a"])).toEqual(["n", "a", "b"]);
  expect(holdOrder(["a", "b"], ["b", "a", "n"])).toEqual(["a", "b", "n"]);
  expect(holdOrder([], ["x", "y"])).toEqual(["x", "y"]);
});

test("shortUntil reads a next run as in 5m / in 8h / in 2d, and now when due", () => {
  const now = 1_000_000_000;
  expect(shortUntil(now + 30_000, now)).toBe("now");
  expect(shortUntil(now - 60_000, now)).toBe("now");
  expect(shortUntil(now + 5 * 60_000, now)).toBe("in 5m");
  expect(shortUntil(now + 8 * 3_600_000 + 1, now)).toBe("in 8h");
  expect(shortUntil(now + 2 * 86_400_000, now)).toBe("in 2d");
});

test("boardMenuRows lists every project's board in order and ticks the selected one only", () => {
  const projects = [
    { id: "a", name: "aftermath" },
    { id: "p", name: "posely-backend" },
    { id: "w", name: "aftermath-web" },
  ];
  expect(boardMenuRows(projects, "p")).toEqual([
    { projectId: "a", name: "aftermath", checked: false },
    { projectId: "p", name: "posely-backend", checked: true },
    { projectId: "w", name: "aftermath-web", checked: false },
  ]);
  expect(boardMenuRows(projects, null).some((r) => r.checked)).toBe(false);
  expect(boardMenuRows([], "a")).toEqual([]);
});

test("selectedBoardId follows the active panel's project, else the panel's project, else the first", () => {
  const ids = ["a", "p", "w"];
  expect(selectedBoardId(ids, "w", "a")).toBe("w");
  // A project of another workspace (or none) in front: the panel's own project.
  expect(selectedBoardId(ids, "other", "p")).toBe("p");
  expect(selectedBoardId(ids, null, "p")).toBe("p");
  expect(selectedBoardId(ids, null, undefined)).toBe("a");
  expect(selectedBoardId(ids, "other", "gone")).toBe("a");
  expect(selectedBoardId([], "a", "a")).toBeNull();
});

test("selectedBoardId names a revealed board over the active panel's project", () => {
  const ids = ["a", "b"];
  // Reveal in sidebar on board b's tab while a chat of a is in front: the card names b.
  expect(selectedBoardId(ids, "a", "a", "b")).toBe("b");
  // A revealed board that left the workspace falls back as before.
  expect(selectedBoardId(ids, "a", "a", "gone")).toBe("a");
  expect(selectedBoardId(ids, "a", "a", null)).toBe("a");
});

test("boardCountsText reads cards, in progress and need you, leaving out the zeros", () => {
  expect(boardCountsText({ cards: 15, inProgress: 3, needsYou: 2 })).toBe("15 cards · 3 in progress · 2 need you");
  expect(boardCountsText({ cards: 9, inProgress: 1, needsYou: 0 })).toBe("9 cards · 1 in progress");
  expect(boardCountsText({ cards: 1, inProgress: 0, needsYou: 1 })).toBe("1 card · 1 needs you");
  expect(boardCountsText({ cards: 0, inProgress: 0, needsYou: 0 })).toBe("No cards");
});

test("boardSummaryText: open always, running and need you only when some", () => {
  expect(boardSummaryText({ open: 12, running: 3, needsYou: 2 })).toBe("12 open · 3 running · 2 need you");
  expect(boardSummaryText({ open: 7, running: 1, needsYou: 0 })).toBe("7 open · 1 running");
  expect(boardSummaryText({ open: 0, running: 0, needsYou: 0 })).toBe("0 open");
});

test("boardCountsFromThreads counts each open card once, In progress, and the chats waiting", () => {
  const threads = [
    thread({ id: "a", card: card("c1", "in_progress") }),
    thread({ id: "b", card: card("c1", "in_progress"), status: "awaiting-approval" }),
    thread({ id: "c", card: card("c2", "done") }),
    thread({ id: "d", card: card("c3", "todo") }),
    thread({ id: "e", status: "awaiting-approval", hidden: true }),
  ];
  expect(boardCountsFromThreads(threads)).toEqual({ open: 2, running: 1, needsYou: 1 });
});

test("reviewsWaiting counts the cards in Review across projects, once each", () => {
  expect(
    reviewsWaiting([
      { threads: [thread({ id: "a", card: card("c1", "review") }), thread({ id: "b", card: card("c1", "review") })] },
      { threads: [thread({ id: "c", card: card("c2", "review") }), thread({ id: "d", card: card("c3", "merge") })] },
    ]),
  ).toBe(2);
  expect(reviewsWaiting([])).toBe(0);
});

test("P8a: archived boards leave the board list for the Archived section, order kept", () => {
  const b = (id: string, archivedAt?: string) => ({ project: archivedAt === undefined ? { id } : { id, archivedAt } });
  const { active, archived } = splitArchivedBoards([b("a"), b("x", "2026-12-18T00:00:00Z"), b("p"), b("y", "2026-12-17T00:00:00Z")]);
  expect(active.map((e) => e.project.id)).toEqual(["a", "p"]);
  expect(archived.map((e) => e.project.id)).toEqual(["x", "y"]);
});
