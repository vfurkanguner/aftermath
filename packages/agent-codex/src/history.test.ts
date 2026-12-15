import { expect, test } from "vite-plus/test";
import { FakeAppServer } from "./fake-app-server.js";
import { codexHistoryTurns, codexThreadSummary, openCodexHistory } from "./history.js";

/** Agent session search: Codex's history through `thread/list` and `thread/read`, text only. */

const thread = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  cwd: "/repo",
  name: null,
  preview: "Why does the login time out?",
  updatedAt: 1_765_000_000,
  createdAt: 1_764_000_000,
  ephemeral: false,
  source: "cli",
  turns: [],
  ...over,
});

test("a listed thread: its title (name, else preview), folder and last update; subagents and ephemeral ones left out", () => {
  expect(codexThreadSummary(thread("a"))).toEqual({ id: "a", cwd: "/repo", title: "Why does the login time out?", updatedAtMs: 1_765_000_000_000 });
  expect(codexThreadSummary(thread("b", { name: "  Login  fix " }))?.title).toBe("Login fix");
  expect(codexThreadSummary(thread("c", { parentThreadId: "a" }))).toBeNull();
  expect(codexThreadSummary(thread("d", { source: { subAgent: { other: "x" } } }))).toBeNull();
  expect(codexThreadSummary(thread("e", { ephemeral: true }))).toBeNull();
  expect(codexThreadSummary({ id: "f" })).toBeNull();
});

test("a thread's turns keep the user's text and the agent's messages only", () => {
  const turns = codexHistoryTurns(
    thread("a", {
      turns: [
        {
          id: "t1",
          status: "completed",
          startedAt: 1_765_000_100,
          items: [
            { type: "userMessage", id: "u", content: [{ type: "text", text: "Why does login time out?" }, { type: "image", url: "x" }] },
            { type: "reasoning", id: "r", summary: ["secret thoughts"] },
            { type: "commandExecution", id: "c", command: "cat auth.ts", aggregatedOutput: "TOOL OUTPUT" },
            { type: "agentMessage", id: "m1", text: "Raised the login timeout to 30s." },
            { type: "agentMessage", id: "m2", text: "  " },
          ],
        },
        { id: "t2", status: "completed", items: [{ type: "commandExecution", id: "c2", command: "ls" }] },
      ],
    }),
  );
  expect(turns).toEqual([
    { id: "t1", at: new Date(1_765_000_100_000).toISOString(), user: "Why does login time out?", assistant: ["Raised the login timeout to 30s."] },
  ]);
  expect(JSON.stringify(turns)).not.toContain("TOOL OUTPUT");
  expect(JSON.stringify(turns)).not.toContain("secret thoughts");
});

test("the client initializes, pages thread/list by cursor, and reads a thread with its turns", async () => {
  const fake = new FakeAppServer();
  fake.on("thread/list", (params) => {
    const cursor = (params as { cursor?: string }).cursor;
    return cursor === undefined
      ? { data: [thread("a"), thread("sub", { parentThreadId: "a" })], nextCursor: "page-2" }
      : { data: [thread("b", { cwd: "/other" })], nextCursor: null };
  });
  fake.on("thread/read", (params) => ({
    thread: thread((params as { threadId: string }).threadId, {
      turns: [{ id: "t1", status: "completed", items: [{ type: "agentMessage", id: "m", text: "Done." }] }],
    }),
  }));
  const client = await openCodexHistory(fake.spawn({ cwd: "/tmp", env: {} }));
  expect(fake.requests("initialize")).toHaveLength(1);
  const listed = await client.list();
  expect(listed.map((t) => [t.id, t.cwd])).toEqual([
    ["a", "/repo"],
    ["b", "/other"],
  ]);
  expect(fake.requests("thread/list").map((m) => m.params)).toEqual([{ limit: 100 }, { cursor: "page-2", limit: 100 }]);
  expect(await client.read("a")).toEqual([{ id: "t1", at: null, user: "", assistant: ["Done."] }]);
  expect(fake.requests("thread/read")[0]?.params).toEqual({ threadId: "a", includeTurns: true });
  client.close();
  expect(fake.closed).toBe(true);
});
