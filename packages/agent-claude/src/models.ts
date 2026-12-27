import type { AgentModel } from "@aftermath/contracts";
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

/** The effort Claude Code uses when none is picked (its `/effort` default). */
const CLAUDE_DEFAULT_EFFORT = "high";

/**
 * AFT-642: the picker's Claude models with the efforts the SDK's catalog (`supportedModels()`)
 * gives each: a row is matched by its id, or by the model an alias row resolves to. A model the
 * catalog says takes no effort loses its effort control; one it does not list keeps the built-in
 * efforts. The built-in rows keep their ids and order (every older thread's id stays labelled); a
 * model newer than the list knows is added, above its family's older ones.
 */
export const claudeModelsFromSdk = (
  base: ReadonlyArray<AgentModel>,
  sdk: ReadonlyArray<SdkRow>,
): ReadonlyArray<AgentModel> => {
  const models = base.map((model) => {
    const row = sdk.find((r) => r.value === model.id) ?? sdk.find((r) => r.resolvedModel === model.id);
    return row === undefined ? model : withEfforts(model, row);
  });
  // Newer than the family's newest built-in one: the CLI also lists every older version it still runs.
  const newest = new Map<string, number>();
  for (const { id } of base) {
    const known = pinnedModel(id);
    if (known !== null) newest.set(known.family, Math.max(newest.get(known.family) ?? 0, known.version));
  }
  const fresh = new Map<string, { readonly found: PinnedModel; readonly row: SdkRow }>();
  for (const row of sdk) {
    const found = pinnedModel(row.resolvedModel ?? row.value);
    if (found !== null && found.version > (newest.get(found.family) ?? 0) && !fresh.has(found.id)) fresh.set(found.id, { found, row });
  }
  // Oldest first, each put above its family's others: the newest ends on top.
  for (const { found, row } of [...fresh.values()].sort((a, b) => a.found.version - b.found.version)) {
    const sibling = models.findIndex((m) => m.id.startsWith(`claude-${found.family}-`));
    // A new family: after the other pinned models, before the aliases that follow the newest.
    const lastPinned = models.findLastIndex((m) => m.id.startsWith("claude-"));
    models.splice(sibling === -1 ? lastPinned + 1 : sibling, 0, withEfforts({ id: found.id, label: found.label }, row));
  }
  return models;
};

type SdkRow = Pick<ModelInfo, "value" | "resolvedModel" | "supportsEffort" | "supportedEffortLevels">;

/** `model` with the efforts `row` gives it. */
const withEfforts = (model: AgentModel, row: SdkRow): AgentModel => {
  const { efforts: _efforts, defaultEffort: _default, ...plain } = model;
  const levels = row.supportsEffort === true ? (row.supportedEffortLevels ?? []) : [];
  if (levels.length === 0) return plain;
  return {
    ...plain,
    efforts: [...levels],
    ...(levels.includes(CLAUDE_DEFAULT_EFFORT) ? { defaultEffort: CLAUDE_DEFAULT_EFFORT } : {}),
  };
};

/**
 * `claude-sonnet-5-6` (or its dated form) as an undated picker row, "Sonnet 5.6"; null for an
 * alias, a context variant (`…[1m]`) or an id of another shape.
 */
const pinnedModel = (id: string): PinnedModel | null => {
  const match = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id);
  if (match === null) return null;
  const [, family, major, minor] = match as unknown as [string, string, string, string | undefined];
  return {
    id: `claude-${family}-${major}${minor === undefined ? "" : `-${minor}`}`,
    label: `${family[0]!.toUpperCase()}${family.slice(1)} ${major}${minor === undefined ? "" : `.${minor}`}`,
    family,
    version: Number(major) * 100 + Number(minor ?? 0),
  };
};

interface PinnedModel {
  readonly id: string;
  readonly label: string;
  readonly family: string;
  /** `5.6` as 506: comparable within a family. */
  readonly version: number;
}

const SDK_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
type SdkEffort = (typeof SDK_EFFORTS)[number];
/** A stored effort the SDK takes, else undefined (the model's own default). */
export const sdkEffort = (effort: string | undefined): SdkEffort | undefined =>
  SDK_EFFORTS.find((e) => e === effort);
