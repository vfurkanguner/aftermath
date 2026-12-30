import type { OutsideAgent, Project, Thread, ThreadEvent } from "@aftermath/contracts";
import { beforeEach, expect, it } from "vite-plus/test";
import { stepOf } from "./service.js";
import { callOutsideTool, findProject, type OutsideLog, type OutsideWorld, spoken, titleOf } from "./tools.js";

const project = (id: string, name: string, path: string): Project => ({ id, name, path }) as Project;
const SHOP = project("p1", "shop", "/w/shop");
const API = project("p2", "api", "/w/shop/api");
const thread = (id: string, projectId: string, status = "idle", over: Partial<Thread> = {}): Thread => ({ id, projectId, title: `T ${id}`, status, sandbox: "workspace", permissionMode: "ask", ...over }) as Thread;
const agent = (over: Partial<OutsideAgent> = {}): OutsideAgent => ({ id: "a", name: "Claude Code", kind: "claude-code", permission: "ask", projectIds: null, connectedAt: 0, lastUsedAt: 0, signedOut: false, lately: [], ...over });

let started: object[];
let sent: string[];
const world: OutsideWorld = {
  projects: async () => [SHOP, API],
  threads: async (id) => [thread("t1", "p1"), thread("t2", "p2")].filter((t) => t.projectId === id),
  thread: async (id) => ({ t1: thread("t1", "p1"), t2: thread("t2", "p2"), busy: thread("busy", "p1", "running"), free: thread("free", "p1", "idle", { sandbox: "off" }), auto: thread("auto", "p1", "idle", { permissionMode: "auto" }) })[id],
  words: async () => [],
  cards: async () => [{ id: "c1", title: "Fix", description: "All of it", column: "backlog" }],
  agents: () => [{ id: "claude", label: "Claude" }],
  start: async (p) => {
    started.push(p);
    return { threadId: "new", turnId: "turn" };
  },
  send: async (id) => {
    sent.push(id);
    return { turnId: "turn" };
  },
  addCard: async (p) => {
    started.push(p);
    return { id: "c9" };
  },
  turn: async () => ({ state: "done", answer: "All good." }),
};
const mine: OutsideLog = { sent: () => undefined, card: () => undefined, answered: () => undefined, ownTurn: (id) => (id === "t2" ? undefined : "turn") };
const call = (name: string, input: object, a = agent()) => callOutsideTool(world, mine, a, name, input as Record<string, unknown>);
beforeEach(() => {
  started = [];
  sent = [];
});

it("finds a project by id, folder, a folder inside it (the nearest one) or name", () => {
  const all = [SHOP, API];
  expect(findProject(all, "p2")).toBe(API);
  expect(findProject(all, "/w/shop/")).toBe(SHOP);
  expect(findProject(all, "/w/shop/api/src")).toBe(API);
  expect(findProject(all, "/w/shopping")).toBeUndefined();
  expect(findProject(all, "Shop")).toBe(SHOP);
});

it("starts work asking first, or without when the owner said so", async () => {
  expect((await call("start_thread", { project: "shop", message: "Find the slow test" })).text).toContain("Started thread new");
  await call("add_card", { project: "shop", title: "Fix" }, agent({ permission: "own" }));
  expect(started).toMatchObject([{ projectId: "p1", title: "Find the slow test", permissionMode: "ask" }, { projectId: "p1", permissionMode: "auto", madeBy: "Claude Code" }]);
  expect(await call("start_thread", { project: "shop", message: "x", agent: "codex" })).toMatchObject({ isError: true });
});

it("reaches nothing outside the projects it was given", async () => {
  const only = agent({ projectIds: ["p1"] });
  expect((await call("list_projects", {}, only)).text).toBe("shop  p1  /w/shop");
  for (const [name, input] of [["start_thread", { project: "api", message: "x" }], ["list_cards", { project: "p2" }], ["read_card", { project: "p2", card: "c1" }], ["list_threads", { project: "/w/shop/api" }], ["add_card", { project: "p2", title: "x" }]] as const) {
    const r = await call(name, input, only);
    // `/w/shop/api` is inside shop, the nearest one it may see.
    if (name === "list_threads") expect(r.text).toContain("t1");
    else expect(r, name).toMatchObject({ isError: true });
  }
  expect(await call("read_thread", { thread: "t2" }, only)).toMatchObject({ isError: true });
  expect(started).toEqual([]);
});

it("writes only in threads it started, once they are done", async () => {
  expect(await call("send_message", { thread: "t2", message: "hi" })).toMatchObject({ isError: true });
  expect(await call("send_message", { thread: "busy", message: "hi" })).toMatchObject({ isError: true });
  expect(sent).toEqual([]);
  expect((await call("send_message", { thread: "t1", message: "hi" })).isError).toBeUndefined();
  expect(sent).toEqual(["t1"]);
  expect((await call("wait_for_answer", { thread: "t1" })).text).toBe("All good.");
  expect(await call("wait_for_answer", { thread: "t2" })).toMatchObject({ isError: true });
});

it("writes no more in a thread the owner gave more freedom than it has", async () => {
  expect(await call("send_message", { thread: "auto", message: "hi" })).toMatchObject({ isError: true });
  expect(await call("send_message", { thread: "free", message: "hi" }, agent({ permission: "own" }))).toMatchObject({ isError: true });
  expect(sent).toEqual([]);
  await call("send_message", { thread: "auto", message: "hi" }, agent({ permission: "own" }));
  expect(sent).toEqual(["auto"]);
});

it("reads a thread as a conversation, and names things in few words", () => {
  const e = (body: object) => ({ body }) as ThreadEvent;
  const events = [e({ type: "user-message", text: "Why?" }), e({ type: "text-delta", text: "Be", parentToolCallId: null }), e({ type: "text-delta", text: "cause", parentToolCallId: null }), e({ type: "text-delta", text: "hidden", parentToolCallId: "x" })];
  expect(spoken(events)).toBe("Asked:\nWhy?\n\nAnswered:\nBecause");
  expect(titleOf(`\n  ${"word ".repeat(30)}`)).toMatch(/^word( word)*…$/);
  expect(stepOf("Bash", { command: "git push\nx" })).toBe("run “git push”");
  expect(stepOf("Edit", { file_path: "/a/cart.ts" })).toBe("change “cart.ts”");
  expect(stepOf("WebFetch", null)).toBe("use WebFetch");
});
