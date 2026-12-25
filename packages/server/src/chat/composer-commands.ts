import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { codexPromptCommands, codexPromptsDir } from "@aftermath/agent-codex";
import { type Actor, type CommandSource, type CommandsSignal, type ComposerCommand, fillInOf, mergeAnnounced, type NotFound } from "@aftermath/contracts";
import { Effect as Eff, type Effect } from "effect";
import { enabledPluginsFor, parseSkillFrontmatter } from "../skills/service.js";

/**
 * AFT-587: each chat's command catalog as its agent last announced it (Claude's init frame and
 * `supportedCommands()`, an ACP agent's `available_commands_update`, Codex's prompts), kept in
 * memory; before a chat's first turn the server reads what the agent would load from disk.
 */
export interface CommandsRegistry {
  readonly note: (threadId: string, signal: CommandsSignal) => void;
  /** The thread's announced commands; null when its agent has announced none yet. */
  readonly get: (threadId: string) => ReadonlyArray<ComposerCommand> | null;
  /** The agent's own terminal-bound names for the thread (hidden from its menu); [] when none said. */
  readonly terminalOnly: (threadId: string) => ReadonlyArray<string>;
  readonly forget: (threadId: string) => void;
}

/** A fill-in sent in a thread: its arguments, the whole message, who sent it. */
export interface FillInRequest {
  readonly threadId: string;
  readonly args: string;
  readonly text: string;
  readonly actor?: Actor;
}

/** Runs one fill-in (AFT-586: `/loop` starts an Aftermath-run loop in the thread); never an agent turn. */
export type FillInRunner = (req: FillInRequest) => Effect.Effect<void, NotFound>;

/** The fill-ins the server can run, by command name (`ChatService.registerFillIn`). */
export interface FillIns {
  readonly register: (name: string, run: FillInRunner) => void;
  /** The names with a runner: the only fill-ins a catalog offers. */
  readonly runnable: () => ReadonlyArray<string>;
  /**
   * Sends a message: a fill-in for this thread (its agent, `own`, has no command of that name;
   * no attachments) goes to its runner and `ran` is returned; anything else goes to `send`, the
   * agent's turn or queue. `own` is read only when the message could be a fill-in.
   */
  readonly route: <A, E, E2>(
    msg: { readonly threadId: string; readonly text: string; readonly attachmentIds: ReadonlyArray<string>; readonly actor?: Actor },
    own: Effect.Effect<ReadonlyArray<ComposerCommand>, E2>,
    send: Effect.Effect<A, E>,
    ran: A,
  ) => Effect.Effect<A, E | E2 | NotFound>;
}

export const makeFillIns = (): FillIns => {
  const runners = new Map<string, FillInRunner>();
  return {
    register: (name, run) => void runners.set(name, run),
    runnable: () => [...runners.keys()],
    route: (msg, own, send, ran) =>
      Eff.gen(function* () {
        if (runners.size === 0 || msg.attachmentIds.length > 0 || !msg.text.trimStart().startsWith("/")) return yield* send;
        const command = fillInOf(msg.text, yield* own, [...runners.keys()]);
        const run = command === null ? undefined : runners.get(command.name);
        if (command === null || run === undefined) return yield* send;
        yield* run({ threadId: msg.threadId, args: command.args, text: msg.text.trim(), ...(msg.actor === undefined ? {} : { actor: msg.actor }) });
        return ran;
      }),
  };
};

export const makeCommandsRegistry = (): CommandsRegistry => {
  const byThread = new Map<string, ReadonlyArray<ComposerCommand>>();
  const terminalByThread = new Map<string, ReadonlyArray<string>>();
  return {
    note: (threadId, signal) => {
      byThread.set(threadId, mergeAnnounced(byThread.get(threadId) ?? [], signal));
      if (signal.terminalOnly !== undefined) terminalByThread.set(threadId, signal.terminalOnly);
    },
    get: (threadId) => byThread.get(threadId) ?? null,
    terminalOnly: (threadId) => terminalByThread.get(threadId) ?? [],
    forget: (threadId) => {
      byThread.delete(threadId);
      terminalByThread.delete(threadId);
    },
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

/** The commands and skills of the plugins a chat in `cwd` loads, named `plugin:name`. */
const claudePluginsIn = async (claudeDir: string, cwd: string): Promise<ComposerCommand[]> => {
  const out: ComposerCommand[] = [];
  for (const { name, commandDirs, skillDirs } of await enabledPluginsFor(claudeDir, cwd)) {
    const named = (c: ComposerCommand) => ({ ...c, name: `${name}:${c.name}` });
    for (const dir of commandDirs) out.push(...(await claudeCommandsIn(dir, "plugin")).map(named));
    for (const dir of skillDirs) out.push(...(await claudeSkillsIn(dir)).map(named));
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
 * and skills, and its enabled plugins' (`plugin:name`); Codex's prompts. An ACP agent announces its own when its session opens: none here.
 */
export const diskCommands = async (input: DiskCommandsInput): Promise<ReadonlyArray<ComposerCommand>> => {
  if (input.agent === "claude") {
    return [
      ...(await claudeCommandsIn(join(input.cwd, ".claude", "commands"), "project")),
      ...(await claudeCommandsIn(join(input.claudeDir, "commands"), "personal")),
      ...(await claudeSkillsIn(join(input.cwd, ".claude", "skills"))),
      ...(await claudeSkillsIn(join(input.claudeDir, "skills"))),
      ...(await claudePluginsIn(input.claudeDir, input.cwd)),
    ];
  }
  if (input.agent === "codex") return codexPromptCommands(codexPromptsDir(input.codexHome, input.home));
  return [];
};
