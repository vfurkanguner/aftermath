import type { AgentModel } from "@aftermath/contracts";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

/** The effort Claude Code uses when none is picked (its `/effort` default). */
const CLAUDE_DEFAULT_EFFORT = "high";

/**
 * AFT-642: the picker's Claude models with the efforts the SDK's catalog (`supportedModels()`)
 * gives each: a row is matched by its id, or by the model an alias row resolves to. A model the
 * catalog says takes no effort loses its effort control; one it does not list keeps the built-in
 * efforts. The list's ids and order stay the built-in ones (every older thread's id stays labelled).
 */
export const claudeModelsFromSdk = (
  base: ReadonlyArray<AgentModel>,
  sdk: ReadonlyArray<Pick<ModelInfo, "value" | "resolvedModel" | "supportsEffort" | "supportedEffortLevels">>,
): ReadonlyArray<AgentModel> =>
  base.map((model) => {
    const row = sdk.find((r) => r.value === model.id) ?? sdk.find((r) => r.resolvedModel === model.id);
    if (row === undefined) return model;
    const { efforts: _efforts, defaultEffort: _default, ...plain } = model;
    const levels = row.supportsEffort === true ? (row.supportedEffortLevels ?? []) : [];
    if (levels.length === 0) return plain;
    return {
      ...plain,
      efforts: [...levels],
      ...(levels.includes(CLAUDE_DEFAULT_EFFORT) ? { defaultEffort: CLAUDE_DEFAULT_EFFORT } : {}),
    };
  });

const SDK_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type SdkEffort = (typeof SDK_EFFORTS)[number];
/** A stored effort the SDK takes, else undefined (the model's own default). */
export const sdkEffort = (effort: string | undefined): SdkEffort | undefined =>
  SDK_EFFORTS.find((e) => e === effort);
