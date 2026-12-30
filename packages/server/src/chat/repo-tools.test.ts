import { ADD_REPO_TOOL } from "@aftermath/contracts";
import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { decide, isOutsideCwd } from "./approval-gate.js";
import { REPO_TOOL_COPY, repoToolsProvider } from "./repo-tools.js";
import { waitingWords } from "./waiting.js";

type Turn = Parameters<ReturnType<typeof repoToolsProvider>>[0];
const turn = {
  threadId: "t", turnId: "u", projectId: "web", cwd: "/w", roots: [], sandboxed: false, caller: "local", starterAccountId: undefined,
  cardTurn: false, unattended: false, origin: "owner", moreRepos: [{ id: "a", name: "app" }],
} satisfies Turn;
const base = { toolName: ADD_REPO_TOOL, input: { repo: "app", why: "It shows profiles" }, cwd: "/p", excluded: [], alwaysAllowed: [ADD_REPO_TOOL] };

test("the owner is asked every time, whatever the mode; turns that may not ask are refused", () => {
  for (const mode of ["auto", "ask", "plan"] as const) expect(decide({ ...base, mode })).toEqual({ kind: "ask", reason: "ask-mode", allowAlways: false });
  expect(decide({ ...base, mode: "auto", cardTurn: true })).toEqual({ kind: "deny" });
  expect(decide({ ...base, mode: "auto", forceAsk: true })).toEqual({ kind: "deny" });
  expect(isOutsideCwd("/p", ADD_REPO_TOOL, base.input)).toBe(true);
  expect(waitingWords(ADD_REPO_TOOL, base.input).text).toBe("Wants to change app too");
});

test("the tool is there only when a repository is left to add, on the owner's own turns", async () => {
  const added: string[] = [];
  const provide = repoToolsProvider({ add: (threadId, repoId) => Effect.sync(() => (added.push(`${threadId} ${repoId}`), { path: "/w/app" })) });
  for (const none of [{ moreRepos: [] }, { moreRepos: undefined }, { cardTurn: true }, { unattended: true }, { caller: "remote-non-owner" as const }]) expect(provide({ ...turn, ...none })).toEqual([]);
  const call = (input: Record<string, unknown>) => Effect.runPromise(provide(turn)[0]!.tools[0]!.call(input));
  expect(await call({ repo: "other" })).toMatchObject({ isError: true, text: REPO_TOOL_COPY.unknown(["app"]) });
  expect(added).toEqual([]);
  expect(await call({ repo: "app" })).toMatchObject({ isError: false, text: REPO_TOOL_COPY.added("app", "/w/app", false) });
  expect(added).toEqual(["t a"]);
  const failing = repoToolsProvider({ add: () => Effect.fail("no") })(turn)[0]!.tools[0]!;
  expect(await Effect.runPromise(failing.call({ repo: "app" }))).toMatchObject({ isError: true });
});
