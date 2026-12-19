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
  return { type: "commands", commands, partial: true, ...(terminal.size === 0 ? {} : { terminalOnly: [...terminal] }) };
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

/**
 * AFT-587: Claude Code's own `/loop` keeps its schedule in the CLI session (its `CronCreate`
 * tool); closing an idle session would end the loop without a word. The adapter keeps a session
 * with a live schedule open (at most `LOOP_KEEP_OPEN_MS`, Claude Code's own expiry of a recurring
 * one), and says so in the chat once.
 */
export const LOOP_KEEP_OPEN_MS = 7 * 86_400_000;
export const LOOP_KEPT_OPEN_NOTICE =
  "Claude Code's own /loop runs in this chat's session: Aftermath keeps the session open while the loop is scheduled (up to 7 days). Stop it with “cancel the loop”, or by deleting the chat.";

export interface LoopTracker {
  /** Schedule calls waiting for their result: create or delete. */
  readonly pending: Map<string, "create" | "delete">;
  /** Schedules created and not deleted. */
  live: number;
  /** When the session may close regardless (ms epoch); 0 with nothing live. */
  until: number;
  /** The notice was given for this session. */
  told: boolean;
}

export const makeLoopTracker = (): LoopTracker => ({ pending: new Map(), live: 0, until: 0, told: false });

/**
 * The tools that schedule this session's own wake-ups: `CronCreate` (an interval /loop),
 * `ScheduleWakeup` (a self-paced /loop's next run), and `CronDelete`, which removes one.
 */
const SCHEDULE_TOOLS: ReadonlySet<string> = new Set(["CronCreate", "ScheduleWakeup", "CronDelete"]);

/**
 * The CLI's own list of what will wake the session (a Stop hook's `session_crons`: CronCreate,
 * ScheduleWakeup, /loop) replaces what the tool calls suggested: a one-shot wake-up that fired and
 * was not set again, or a schedule removed some other way, no longer holds the session.
 */
export const syncLoopTracker = (t: LoopTracker, crons: ReadonlyArray<unknown>, now: number = Date.now()): void => {
  t.pending.clear();
  t.live = crons.length;
  t.until = crons.length > 0 ? Math.max(t.until, now + LOOP_KEEP_OPEN_MS) : 0;
};

/** True while the tracker holds a live schedule the session must stay open for. */
export const keepsSessionOpen = (t: LoopTracker, now: number = Date.now()): boolean => t.live > 0 && now < t.until;

/**
 * Follows a frame's events: a `CronCreate` or `ScheduleWakeup` that succeeded adds a live schedule,
 * a `CronDelete` that succeeded removes one. Returns the notice to show when the first one starts, else null.
 */
export const followLoopTools = (
  t: LoopTracker,
  events: ReadonlyArray<{ readonly type: string; readonly name?: string; readonly toolCallId?: string; readonly isError?: boolean }>,
  now: number = Date.now(),
): string | null => {
  let notice: string | null = null;
  for (const e of events) {
    if (e.type === "tool-call" && e.toolCallId !== undefined && e.name !== undefined && SCHEDULE_TOOLS.has(e.name)) {
      t.pending.set(e.toolCallId, e.name === "CronDelete" ? "delete" : "create");
    } else if (e.type === "tool-result" && e.toolCallId !== undefined && t.pending.has(e.toolCallId)) {
      const kind = t.pending.get(e.toolCallId)!;
      t.pending.delete(e.toolCallId);
      if (e.isError === true) continue;
      if (kind === "create") {
        t.live += 1;
        t.until = now + LOOP_KEEP_OPEN_MS;
        if (!t.told) {
          t.told = true;
          notice = LOOP_KEPT_OPEN_NOTICE;
        }
      } else {
        t.live = Math.max(0, t.live - 1);
        if (t.live === 0) t.until = 0;
      }
    }
  }
  return notice;
};
