import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { codexPromptCommands, codexPromptsDir } from "@aftermath/agent-codex";
import { type CommandSource, type CommandsSignal, type ComposerCommand, mergeAnnounced } from "@aftermath/contracts";
import { parseSkillFrontmatter } from "../skills/service.js";

/**
 * AFT-587: each chat's command catalog as its agent last announced it (Claude's init frame and
 * `supportedCommands()`, an ACP agent's `available_commands_update`, Codex's prompts), kept in
 * memory; before a chat's first turn the server reads what the agent would load from disk.
 */
export interface CommandsRegistry {
  readonly note: (threadId: string, signal: CommandsSignal) => void;
  /** The thread's announced commands; null when its agent has announced none yet. */
  readonly get: (threadId: string) => ReadonlyArray<ComposerCommand> | null;
  readonly forget: (threadId: string) => void;
}

export const makeCommandsRegistry = (): CommandsRegistry => {
  const byThread = new Map<string, ReadonlyArray<ComposerCommand>>();
  return {
    note: (threadId, signal) => byThread.set(threadId, mergeAnnounced(byThread.get(threadId) ?? [], signal)),
    get: (threadId) => byThread.get(threadId) ?? null,
    forget: (threadId) => void byThread.delete(threadId),
  };
};

const MAX_FILE_BYTES = 256 * 1024;

/** A Claude command file's frontmatter `description` and `argument-hint` (else its first line). */
const commandMeta = (text: string): { description: string; argumentHint: string } => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta = new Map<string, string>();
  if (m !== null) {
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv !== null) meta.set(kv[1]!.toLowerCase(), kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  const body = m === null ? text : text.slice(m[0].length);
  const first = body.split(/\r?\n/).find((l) => l.trim() !== "")?.trim().replace(/^#+\s*/, "") ?? "";
  return { description: meta.get("description") ?? first.slice(0, 200), argumentHint: meta.get("argument-hint") ?? "" };
};

/** `.claude/commands/**.md` under `dir` (a subfolder `a/b.md` is `/a:b`, as Claude Code names it). */
export const claudeCommandsIn = async (dir: string, source: CommandSource, prefix = ""): Promise<ComposerCommand[]> => {
  let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: ComposerCommand[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    if (e.isDirectory() && prefix === "") out.push(...(await claudeCommandsIn(join(dir, e.name), source, `${e.name}:`)));
    else if (e.isFile() && e.name.endsWith(".md")) {
      try {
        const text = await readFile(join(dir, e.name), "utf8");
        if (text.length > MAX_FILE_BYTES) continue;
        out.push({ name: `${prefix}${e.name.slice(0, -3)}`, ...commandMeta(text), source });
      } catch {
        // Unreadable: left out.
      }
    }
  }
  return out;
};

/** `<dir>/<name>/SKILL.md` skills. */
const claudeSkillsIn = async (dir: string): Promise<ComposerCommand[]> => {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const out: ComposerCommand[] = [];
  for (const name of names) {
    try {
      const text = await readFile(join(dir, name, "SKILL.md"), "utf8");
      const meta = parseSkillFrontmatter(text);
      out.push({ name: meta.name || name, description: meta.description, argumentHint: "", source: "skill" });
    } catch {
      // No SKILL.md: not a skill.
    }
  }
  return out;
};

export interface DiskCommandsInput {
  readonly agent: string;
  /** The chat's folder (its project, or its worktree). */
  readonly cwd: string;
  /** The owner's `~/.claude`. */
  readonly claudeDir: string;
  /** The account's `CODEX_HOME` (null: the owner's `~/.codex`). */
  readonly codexHome: string | null;
  readonly home: string;
}

/**
 * What the agent would load before its session says so: Claude's project and personal commands
 * and skills; Codex's prompts. An ACP agent announces its own when its session opens: none here.
 */
export const diskCommands = async (input: DiskCommandsInput): Promise<ReadonlyArray<ComposerCommand>> => {
  if (input.agent === "claude") {
    return [
      ...(await claudeCommandsIn(join(input.cwd, ".claude", "commands"), "project")),
      ...(await claudeCommandsIn(join(input.claudeDir, "commands"), "personal")),
      ...(await claudeSkillsIn(join(input.cwd, ".claude", "skills"))),
      ...(await claudeSkillsIn(join(input.claudeDir, "skills"))),
    ];
  }
  if (input.agent === "codex") return codexPromptCommands(codexPromptsDir(input.codexHome, input.home));
  return [];
};
