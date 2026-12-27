import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { type ClaudeAdapterOptions, makeClaudeAdapter } from "./index.js";

test("draftText runs on the host's credential, a project's own key before it, and reports its cost", async () => {
  const envs: Array<Record<string, string | undefined>> = [];
  const query = ((p: { options: { env: Record<string, string | undefined>; tools: unknown } }) => {
    envs.push(p.options.env);
    expect(p.options.tools).toEqual([]);
    return (async function* () {
      yield { type: "result", subtype: "success", result: "text", total_cost_usd: 0.03 };
    })();
  }) as unknown as NonNullable<ClaudeAdapterOptions["query"]>;
  const draft = makeClaudeAdapter({ query }).draftText!;
  const costs: number[] = [];
  const req = {
    account: { id: "a", kind: "claude", configDir: null },
    system: "s",
    prompt: "p",
    model: "haiku",
    agentCredentialEnv: { ANTHROPIC_API_KEY: "host" },
    onCost: (usd: number) => costs.push(usd),
  } as const;
  expect(await Effect.runPromise(draft(req))).toBe("text");
  await Effect.runPromise(draft({ ...req, projectEnv: { ANTHROPIC_API_KEY: "project" } }));
  await Effect.runPromise(draft({ ...req, agentCredentialEnv: {} }));
  expect(envs.map((e) => e.ANTHROPIC_API_KEY)).toEqual(["host", "project", undefined]);
  expect(costs).toEqual([0.03, 0.03, 0.03]);
});
