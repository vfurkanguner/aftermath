import { CLAUDE_MODELS } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { claudeModelsFromSdk } from "./models.js";

/** AFT-642: the SDK's model catalog (`supportedModels()`) decides which efforts the picker offers. */

const sdkRow = (value: string, over: Record<string, unknown> = {}) => ({ value, displayName: value, description: "", ...over });

test("a model that supports effort offers the SDK's levels, High as its default", () => {
  const models = claudeModelsFromSdk(CLAUDE_MODELS, [
    sdkRow("claude-opus-5-5", { supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] }),
  ]);
  expect(models.find((m) => m.id === "claude-opus-5-5")).toEqual({
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
  });
});

test("a model the SDK says takes no effort gets no effort control", () => {
  const models = claudeModelsFromSdk(CLAUDE_MODELS, [sdkRow("claude-sonnet-5-5", { supportsEffort: false })]);
  const sonnet = models.find((m) => m.id === "claude-sonnet-5-5");
  expect(sonnet).toEqual({ id: "claude-sonnet-5-5", label: "Sonnet 5.5" });
});

test("an alias row matches the SDK's row through its resolved model; unknown rows keep the built-in efforts", () => {
  const models = claudeModelsFromSdk(CLAUDE_MODELS, [
    sdkRow("opus", { resolvedModel: "claude-opus-5-5", supportsEffort: true, supportedEffortLevels: ["low", "high"] }),
  ]);
  expect(models.find((m) => m.id === "opus")?.efforts).toEqual(["low", "high"]);
  expect(models.find((m) => m.id === "claude-haiku-5-5")).toEqual(CLAUDE_MODELS.find((m) => m.id === "claude-haiku-5-5"));
  expect(models.map((m) => m.id)).toEqual(CLAUDE_MODELS.map((m) => m.id));
});

test("the built-in catalog: Opus offers effort with High by default, Haiku none", () => {
  expect(CLAUDE_MODELS.find((m) => m.id === "claude-opus-5-5")).toMatchObject({ defaultEffort: "high" });
  expect(CLAUDE_MODELS.find((m) => m.id === "claude-opus-5-5")?.efforts).toContain("low");
  expect(CLAUDE_MODELS.find((m) => m.id === "claude-haiku-5-5")?.efforts).toBeUndefined();
});
