import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandSource, CommandsSignal, ComposerCommand } from "@aftermath/contracts";

/**
 * AFT-587: the session's slash commands and skills as the composer's catalog. The init frame
 * names them (`slash_commands`, `skills`, `terminal_slash_commands`); `supportedCommands()` and a
 * `commands_changed` frame give each its description and argument hint.
 */

interface SdkCommand {
  readonly name: string;
  readonly description?: string;
  readonly argumentHint?: string;
  readonly builtin?: boolean;
}

/**
 * Where a command came from. `skills`: the session's skill names. `isProjectCommand`: whether the
 * chat's folder defines it (`.claude/commands/<name>.md`); absent, a non-built-in that is no skill
 * or plugin command counts as the owner's own.
 */
export const claudeCommandSource = (
  cmd: SdkCommand,
  skills: ReadonlySet<string>,
  isProjectCommand?: (name: string) => boolean,
): CommandSource => {
  if (cmd.builtin === true) return "builtin";
  if (skills.has(cmd.name)) return "skill";
  // A project's `.claude/commands/<dir>/<name>.md` is `/dir:name`, as a plugin's command is.
  if (isProjectCommand?.(cmd.name) === true) return "project";
  return cmd.name.includes(":") ? "plugin" : "personal";
};

/** True when `cwd` defines `/name` (`a:b` lives at `.claude/commands/a/b.md`) or a project skill of that name. */
export const projectCommandIn = (cwd: string) => (name: string): boolean => {
  const parts = name.split(":");
  if (parts.some((p) => p === "" || p === "." || p === ".." || p.includes("/"))) return false;
  return existsSync(join(cwd, ".claude", "commands", ...parts) + ".md") || existsSync(join(cwd, ".claude", "skills", name, "SKILL.md"));
};

/** The init frame's names (no descriptions yet): a partial signal, or null when the frame has none. */
export const commandsFromInit = (frame: unknown): CommandsSignal | null => {
  if (typeof frame !== "object" || frame === null) return null;
  const { slash_commands, skills, terminal_slash_commands } = frame as Record<string, unknown>;
  if (!Array.isArray(slash_commands)) return null;
  const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
  const skillSet = new Set(strings(skills));
  const terminal = new Set(strings(terminal_slash_commands));
  const names = [...new Set([...strings(slash_commands), ...skillSet])].filter((n) => !terminal.has(n));
  const commands: ComposerCommand[] = names.map((name) => ({
    name,
    description: "",
    argumentHint: "",
    // Unknown until the full list: a skill is a skill, a plugin's has a colon, the rest the CLI's own.
    source: skillSet.has(name) ? "skill" : name.includes(":") ? "plugin" : "builtin",
  }));
  return { type: "commands", commands, partial: true };
};

/** `supportedCommands()` or a `commands_changed` frame's list, as the full catalog. */
export const commandsFromSdk = (
  list: ReadonlyArray<SdkCommand>,
  skills: ReadonlySet<string>,
  isProjectCommand?: (name: string) => boolean,
): CommandsSignal => ({
  type: "commands",
  commands: list
    .filter((c) => typeof c.name === "string" && c.name !== "")
    .map((c) => ({
      name: c.name.replace(/^\//, ""),
      description: typeof c.description === "string" ? c.description : "",
      argumentHint: typeof c.argumentHint === "string" ? c.argumentHint : "",
      source: claudeCommandSource(c, skills, isProjectCommand),
    })),
});
