import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { DbError, NotFound } from "./errors.js";

/*
 * Skills and Plugins (UI v2, docs/design/ui-v2/V2Skills.dc.html and V2Plugins.dc.html). Both read
 * what the agent's CLI already loads; nothing is kept in the database.
 *
 * Skills: every `SKILL.md` under a project's `.claude/skills/`, the owner's `~/.claude/skills/`
 * (Personal), and each enabled plugin's `skills/`. A skill is switched off with a
 * `Skill(<name>)` deny rule in `~/.claude/settings.json` (`permissions.deny`), which the CLI and
 * every Aftermath turn read (`settingSources` holds `user`): the agent can then not load it.
 *
 * Plugins: the installed ones from `~/.claude/plugins/installed_plugins.json`, switched by
 * `enabledPlugins` in `~/.claude/settings.json` (as `/plugin` does), and the ones the known
 * marketplaces offer that are not installed (Discover).
 */

export const SKILL_SCOPES = ["project", "personal", "plugin"] as const;
export const SkillScope = Schema.Literals(SKILL_SCOPES);
export type SkillScope = typeof SkillScope.Type;

export const SkillItem = Schema.Struct({
  /** The name the agent loads it by: `name`, or `plugin:name` for a plugin's skill. */
  name: Schema.String,
  description: Schema.String,
  scope: SkillScope,
  /** The project's name, "Personal", or the plugin's name. */
  source: Schema.String,
  /** A project skill's project. */
  projectId: Schema.optionalKey(Schema.String),
  /** The skill's `SKILL.md`, absolute. */
  path: Schema.String,
  /** False when `~/.claude/settings.json` denies `Skill(<name>)`. */
  enabled: Schema.Boolean,
});
export type SkillItem = typeof SkillItem.Type;

export const SkillsList = Schema.Struct({ skills: Schema.Array(SkillItem) });
export type SkillsList = typeof SkillsList.Type;

/** What a plugin adds, from its folder: MCP servers, commands, skills, agents, hooks. */
export const PluginParts = Schema.Struct({
  mcp: Schema.Boolean,
  commands: Schema.Int,
  skills: Schema.Array(Schema.String),
  agents: Schema.Int,
  hooks: Schema.Boolean,
});
export type PluginParts = typeof PluginParts.Type;

export const PluginItem = Schema.Struct({
  /** `name@marketplace`, the key `enabledPlugins` and `/plugin install` use. */
  key: Schema.String,
  name: Schema.String,
  marketplace: Schema.String,
  description: Schema.String,
  /** The author's name, or the marketplace's when the plugin names none. */
  author: Schema.String,
  /** Discover only: the marketplace's category for it ("" when none). */
  category: Schema.String,
  installed: Schema.Boolean,
  /** Installed and switched on in `enabledPlugins`. */
  enabled: Schema.Boolean,
  /** Installed only: what its folder holds. */
  parts: Schema.optionalKey(PluginParts),
  /**
   * The plugin's own icon as a `data:image/…` URL, when its plugin.json or marketplace entry
   * declares an `icon` (an image file inside the plugin's folder, or a data URL; a remote URL is
   * never fetched). The app draws it before the brand logo and the neutral fallback.
   */
  icon: Schema.optionalKey(Schema.String),
});
export type PluginItem = typeof PluginItem.Type;

export const PluginsList = Schema.Struct({
  installed: Schema.Array(PluginItem),
  discover: Schema.Array(PluginItem),
});
export type PluginsList = typeof PluginsList.Type;

/** `~/.claude/settings.json` is not a JSON object Aftermath can edit, or the write failed. */
export class SettingsWriteFailed extends Schema.TaggedError<SettingsWriteFailed>()("SettingsWriteFailed", {
  message: Schema.String,
}) {}

/** A new skill's name or description is not valid, or a skill of that name is already there. */
export class SkillInvalid extends Schema.TaggedError<SkillInvalid>()("SkillInvalid", {
  message: Schema.String,
}) {}

const Errors = Schema.Union([SettingsWriteFailed, NotFound, DbError]);

/** A new skill's folder name: lower-case letters, digits and dashes (the CLI's own rule). */
export const NEW_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const NEW_SKILL_NAME_MAX = 64;
export const SKILL_DESCRIPTION_MAX = 1024;

/** The first problem with a new skill's name and description, or null. */
export const newSkillProblem = (name: string, description: string): string | null => {
  if (name.length === 0 || name.length > NEW_SKILL_NAME_MAX || !NEW_SKILL_NAME_RE.test(name))
    return `A name is 1 to ${NEW_SKILL_NAME_MAX} lower-case letters, digits and dashes.`;
  if (description.trim() === "") return "Say when an agent should use it.";
  if (description.length > SKILL_DESCRIPTION_MAX) return `A description is at most ${SKILL_DESCRIPTION_MAX} characters.`;
  return null;
};

/** The SKILL.md a new skill starts with. */
export const newSkillFile = (name: string, description: string): string =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description.trim().replace(/\s+/g, " "))}\n---\n\n# ${name}\n\nWrite the steps the agent follows here.\n`;


export const SkillsRpcs = RpcGroup.make(
  Rpc.make("ListSkills", { payload: {}, success: SkillsList, error: Schema.Union([DbError]) }),
  Rpc.make("SetSkillEnabled", { payload: { name: Schema.String, enabled: Schema.Boolean }, error: Errors }),
  /** Makes `<name>/SKILL.md` in the project's `.claude/skills/` (`projectId`) or `~/.claude/skills/` (Personal). */
  Rpc.make("CreateSkill", {
    payload: { name: Schema.String, description: Schema.String, projectId: Schema.optionalKey(Schema.String) },
    success: SkillItem,
    error: Schema.Union([SkillInvalid, NotFound, DbError]),
  }),
  Rpc.make("ListPlugins", { payload: {}, success: PluginsList, error: Schema.Union([DbError]) }),
  Rpc.make("SetPluginEnabled", { payload: { key: Schema.String, enabled: Schema.Boolean }, error: Errors }),
);

// ---------------------------------------------------------------- pure helpers

/** A skill name the CLI accepts (`plugin:skill` for a plugin's). */
export const SKILL_NAME_RE = /^[A-Za-z0-9_.-]{1,64}(?::[A-Za-z0-9_.-]{1,64})?$/;
/** A plugin key: `name@marketplace`. */
export const PLUGIN_KEY_RE = /^[A-Za-z0-9_.-]{1,128}@[A-Za-z0-9_.-]{1,128}$/;

/** The deny rule that switches a skill off. */
export const skillDenyRule = (name: string): string => `Skill(${name})`;

/** The chips under an installed plugin: "MCP server", "2 commands", "pr-review skill", "3 skills". */
export const pluginPartLabels = (parts: PluginParts): string[] => {
  const out: string[] = [];
  const n = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;
  if (parts.mcp) out.push("MCP server");
  if (parts.commands > 0) out.push(n(parts.commands, "command"));
  if (parts.skills.length === 1) out.push(`${parts.skills[0]} skill`);
  else if (parts.skills.length > 1) out.push(n(parts.skills.length, "skill"));
  if (parts.agents > 0) out.push(n(parts.agents, "agent"));
  if (parts.hooks) out.push("Hooks");
  return out;
};
