import { describe, expect, test } from "vite-plus/test";
import { listCodexModels } from "./index.js";
import type { RpcClient } from "./rpc.js";

/** AFT-642: the Codex catalog's reasoning efforts reach the picker, and the picked one each turn. */

const clientOf = (data: unknown[]): RpcClient =>
  ({ request: async () => ({ data, nextCursor: null }) }) as unknown as RpcClient;

describe("Codex model catalog → efforts", () => {
  test("a model's supported reasoning efforts and default come with it", async () => {
    const models = await listCodexModels(
      clientOf([
        {
          id: "m1",
          model: "gpt-5.5",
          displayName: "GPT-5.5",
          supportedReasoningEfforts: [
            { reasoningEffort: "low", description: "" },
            { reasoningEffort: "medium", description: "" },
            { reasoningEffort: "high", description: "" },
          ],
          defaultReasoningEffort: "medium",
        },
      ]),
    );
    expect(models).toEqual([{ id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" }]);
  });

  test("a model with no efforts gets no effort control", async () => {
    const models = await listCodexModels(clientOf([{ id: "m2", model: "gpt-mini", supportedReasoningEfforts: [] }]));
    expect(models).toEqual([{ id: "gpt-mini", label: "gpt-mini" }]);
  });
});
