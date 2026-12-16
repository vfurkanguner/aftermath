import { terminalIdOfToolResult } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { TERMINAL_TOOL_COPY, type TerminalToolsTurn, terminalToolsProvider } from "./mcp-tools.js";

const TURN: TerminalToolsTurn = { threadId: "t1", projectId: "p1", caller: "local", cardTurn: false, unattended: false };

const make = (fail = false) => {
  const opened: unknown[] = [];
  const written: [string, string][] = [];
  const provider = terminalToolsProvider({
    open: (input) => {
      opened.push(input);
      return fail
        ? Effect.fail("cwd-missing")
        : Effect.succeed({ terminalId: "term-1", projectId: input.projectId, threadId: input.threadId, pid: 42, shell: "zsh" });
    },
    write: (id, data) => Effect.sync(() => void written.push([id, data])),
    promptDelayMs: 0,
  });
  return { provider, opened, written };
};

const call = (provider: ReturnType<typeof make>["provider"], input: Record<string, unknown>, turn = TURN) => {
  const tool = provider(turn)[0]!.tools.find((t) => t.name === "terminal_open")!;
  return Effect.runPromise(tool.call(input));
};

test("owner chats only: never a card's turn, an unattended chat or a remote non-owner", () => {
  const { provider } = make();
  expect(provider(TURN).map((s) => s.name)).toEqual(["aftermath-terminal"]);
  expect(provider({ ...TURN, cardTurn: true })).toEqual([]);
  expect(provider({ ...TURN, unattended: true })).toEqual([]);
  expect(provider({ ...TURN, caller: "remote-non-owner" })).toEqual([]);
  const params = provider(TURN)[0]!.tools[0]!.params.map((p) => p.name);
  expect(params).toEqual(["command", "show"]);
});

test("opens the chat's shell and types the command at the prompt without running it; the result names the terminal", async () => {
  const { provider, opened, written } = make();
  const r = await call(provider, { command: "ssh deploy@example.com" });
  expect(r.isError).toBe(false);
  expect(opened).toEqual([{ projectId: "p1", threadId: "t1", cols: 100, rows: 30 }]);
  expect(written, "no Return: the owner runs it").toEqual([["term-1", "ssh deploy@example.com"]]);
  expect(terminalIdOfToolResult(r.text)).toBe("term-1");
  expect(r.text).toContain("not run");
});

test("no command: an empty shell; control characters (a Return, an escape) are refused before anything opens", async () => {
  const { provider, opened, written } = make();
  expect((await call(provider, {})).isError).toBe(false);
  expect(written).toEqual([]);
  for (const command of ["rm -rf ~\n", "echo hi\rrm x", "a\u001b[200~b", "x\ty"]) {
    expect(await call(provider, { command })).toEqual({ text: TERMINAL_TOOL_COPY.notTypeable, isError: true });
  }
  expect(opened).toHaveLength(1);
  expect((await call(provider, { command: "x".repeat(2001) })).isError).toBe(true);
});

test("a shell that cannot open is a tool error", async () => {
  const { provider } = make(true);
  expect(await call(provider, {})).toEqual({ text: TERMINAL_TOOL_COPY.unavailable, isError: true });
});
