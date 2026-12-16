import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_INFO } from "@aftermath/agent-antigravity";
import { CODEX_INFO } from "@aftermath/agent-codex";
import { makeScriptedAdapter } from "@aftermath/agent-scripted";
import { type AgentAdapter, type TurnContext, cleanSuggestion } from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { suggestionToStore } from "./suggestions.js";

/*
 * AFT-530: when a suggested next message is stored for a turn, and which (fake) providers make one.
 */

const base = { raw: "Run the tests", turnId: "t2", enabled: true, idle: true, last: { turnId: "t2", type: "turn-completed" } };

test("a suggestion is stored for the thread's last turn once it completed", () => {
  expect(suggestionToStore(base)).toBe("Run the tests");
});

test("no suggestion when off, while a turn runs, after a failed or stopped turn, or once something came after it", () => {
  expect(suggestionToStore({ ...base, enabled: false })).toBeNull();
  expect(suggestionToStore({ ...base, idle: false })).toBeNull();
  expect(suggestionToStore({ ...base, last: { turnId: "t2", type: "turn-failed" } })).toBeNull();
  expect(suggestionToStore({ ...base, last: { turnId: "t2", type: "turn-interrupted" } })).toBeNull();
  // A newer turn (its message already stored), or an empty thread.
  expect(suggestionToStore({ ...base, last: { turnId: "t3", type: "user-message" } })).toBeNull();
  expect(suggestionToStore({ ...base, last: null })).toBeNull();
  // A second suggestion for the same turn: the first is now the last event.
  expect(suggestionToStore({ ...base, last: { turnId: "t2", type: "suggestion" } })).toBeNull();
  expect(suggestionToStore({ ...base, raw: "  \n " })).toBeNull();
});

test("a suggestion is cut to one short line", () => {
  expect(cleanSuggestion("\n  \"Commit this\"  \nand more")).toBe("Commit this");
  const long = cleanSuggestion(`${"word ".repeat(60)}end`);
  expect(long).not.toBeNull();
  expect(long!.length).toBeLessThanOrEqual(120);
  expect(long!.endsWith(" ")).toBe(false);
});

// The scripted stand-ins, as the registry builds them for E2E.
const dir = mkdtempSync(join(tmpdir(), "aft530-"));
writeFileSync(join(dir, "suggest.json"), JSON.stringify({ steps: [{ type: "text", text: "Tests written." }], suggestion: "Run the tests" }));
writeFileSync(join(dir, "fail.json"), JSON.stringify({ steps: [{ type: "fail", message: "boom" }], suggestion: "Try again" }));

const ctxFor = (text: string, over: Partial<TurnContext> = {}): TurnContext =>
  ({
    threadId: "thread-1",
    turnId: "turn-1",
    cwd: dir,
    model: "default",
    resumeSessionId: null,
    usageBaseline: null,
    input: { text, attachments: [] },
    approve: () => Effect.succeed("allow" as const),
    isOutsideCwd: () => false,
    account: { id: "acc-1", kind: "claude", configDir: null },
    sandbox: null,
    agentEnv: {},
    suggestNext: true,
    ...over,
  }) as TurnContext;

const suggestionsOf = async (adapter: AgentAdapter, ctx: TurnContext): Promise<string[]> => {
  const heard: string[] = [];
  adapter.onBackground?.({ subagent: () => {}, turn: () => {}, suggestion: (_t, turnId, text) => heard.push(`${turnId}:${text}`) });
  await Effect.runPromise(Stream.runDrain(adapter.startTurn(ctx)));
  await new Promise((resolve) => setTimeout(resolve, 600));
  return heard;
};

test("per provider: Claude and Codex stand-ins suggest after a completed turn; Antigravity never does", async () => {
  const claude = makeScriptedAdapter(dir);
  const codex = makeScriptedAdapter(dir, { info: { ...CODEX_INFO, scripted: true } });
  const antigravity = makeScriptedAdapter(dir, { info: { ...ANTIGRAVITY_INFO, scripted: true }, suggests: false });
  expect(await suggestionsOf(claude, ctxFor("suggest"))).toEqual(["turn-1:Run the tests"]);
  expect(await suggestionsOf(codex, ctxFor("suggest"))).toEqual(["turn-1:Run the tests"]);
  expect(await suggestionsOf(antigravity, ctxFor("suggest"))).toEqual([]);
});

test("no suggestion without suggestNext, or after a failed turn", async () => {
  expect(await suggestionsOf(makeScriptedAdapter(dir), ctxFor("suggest", { suggestNext: false }))).toEqual([]);
  expect(await suggestionsOf(makeScriptedAdapter(dir), ctxFor("fail"))).toEqual([]);
});
