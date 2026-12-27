import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AgentId } from "./domain.js";
import { DbError, NotFound } from "./errors.js";

/*
 * AFT-587: the composer's "/" menu. A chat's command catalog is what the chat's agent offers, as
 * its own CLI does: Claude's slash commands and skills (the SDK's init frame and
 * `supportedCommands()`), Codex's custom prompts (`~/.codex/prompts`), and an ACP agent's
 * `available_commands_update` (Antigravity, Muse); plus Aftermath's fill-ins where the agent has
 * none. An agent command is sent as the prompt text (`/name args`): that is how each of these
 * agents runs its own commands (an ACP agent's commands are prompts starting with `/`).
 */

export const COMMAND_SOURCES = ["builtin", "project", "personal", "plugin", "skill", "fill-in"] as const;
export const CommandSource = Schema.Literals(COMMAND_SOURCES);
export type CommandSource = typeof CommandSource.Type;

/** The menu's group headings, in `COMMAND_SOURCES` order. */
export const COMMAND_SOURCE_LABELS: Readonly<Record<CommandSource, string>> = {
  builtin: "Built-in",
  project: "Project",
  personal: "Personal",
  plugin: "Plugin",
  skill: "Skills",
  "fill-in": "Aftermath",
};

export const ComposerCommand = Schema.Struct({
  /** Without the leading slash (`review`, `plugin:skill`). */
  name: Schema.String,
  description: Schema.String,
  /** What goes after it (`<file>`); "" when it takes nothing. */
  argumentHint: Schema.String,
  source: CommandSource,
});
export type ComposerCommand = typeof ComposerCommand.Type;

export const CommandCatalog = Schema.Struct({ commands: Schema.Array(ComposerCommand) });
export type CommandCatalog = typeof CommandCatalog.Type;

/**
 * The agent's commands as it announced them for a session. NOT an `EventBody`: the server keeps
 * the latest per thread (the composer's catalog) and drops it from the thread. Each signal
 * replaces the previous list, except a `partial` one (names only, from an init frame), which never
 * drops the descriptions a fuller list already gave.
 */
export interface CommandsSignal {
  readonly type: "commands";
  readonly commands: ReadonlyArray<ComposerCommand>;
  readonly partial?: boolean;
  /**
   * The agent's own list of terminal-bound commands (Claude's `terminal_slash_commands`): kept for
   * the thread and hidden from every later list too, since a fuller list does not repeat it.
   */
  readonly terminalOnly?: ReadonlyArray<string>;
}

/**
 * Aftermath's fill-ins (owner decision 2026-12-19): a command an agent does not have, with Claude
 * Code's name, syntax and behaviour. Offered only when the chat's agent has no command of that
 * name; where it has one, its own runs. Aftermath runs a fill-in itself (never an agent turn):
 * the server's runner for it (`ChatService.registerFillIn`; AFT-586 registers `/loop`) takes the
 * message instead of the agent. A fill-in with no runner is never offered, but for those in
 * `PROMPT_FILL_INS`.
 */
export const FILL_IN_COMMANDS: ReadonlyArray<ComposerCommand> = [
  {
    name: "loop",
    description: "Run a prompt or slash command on a recurring interval in this thread",
    argumentHint: "[interval] <prompt>",
    source: "fill-in",
  },
  {
    name: "design",
    description: "Draw screens on a canvas, then build them",
    argumentHint: "<what to design>",
    source: "fill-in",
  },
  {
    name: "pdf",
    description: "Make a PDF, or open one and work on it",
    argumentHint: "<what it should say, or which file>",
    source: "fill-in",
  },
  {
    name: "sheet",
    description: "Make a spreadsheet with formulas",
    argumentHint: "<what it works out>",
    source: "fill-in",
  },
  {
    name: "whiteboard",
    description: "Draw a flow, a plan or notes on a whiteboard",
    argumentHint: "<what to draw>",
    source: "fill-in",
  },
];

/**
 * Fill-ins that are a turn of the agent's own: the message stays as typed in the chat, and the
 * agent gets this in its place. They need no runner.
 */
export const PROMPT_FILL_INS: Readonly<Record<string, (args: string) => string>> = {
  pdf: (args) =>
    [
      args === "" ? "The owner wants to work on a PDF and has not said which. Ask them in one short question whether to open a file or to make one, and make nothing yet." : `The owner asks about a PDF:\n\n${args}`,
      "Use the pdf_ tools (aftermath-artifacts); it shows in Aftermath's side panel. One that is there: open it with pdf_open and read it with pdf_read before you say anything about it, and give the page with each thing you say. To point something out, highlight it with a note (pdf_highlight), then bring the owner to it (pdf_show). One to make: write the page as HTML for paper and make it with pdf_create, then read it back and fix what falls badly between pages. Do not change the project's files.",
    ].join("\n\n"),
  sheet: (args) =>
    [
      args === "" ? "The owner wants a spreadsheet and has not said of what. Start an empty one with sheet_create, titled Spreadsheet, and say in one line that they can fill it in or tell you what it should work out." : `The owner asks for a spreadsheet:\n\n${args}`,
      "Make it in Aftermath's side panel with the sheet_ tools (aftermath-artifacts), not as a file in the project. Name the columns in a first row (header true), keep what is put in apart from what is worked out, write every total and rate as a formula, and give numbers their kind with sheet_format. Read it once at the end and fix any cell that is an error. Then answer in a line or two: what it says, not what you did.",
    ].join("\n\n"),
  whiteboard: (args) =>
    [
      args === "" ? "The owner wants a whiteboard and has not said of what. Start an empty one with whiteboard_create, titled Whiteboard, and say in one line that they can draw on it or tell you what to put there." : `The owner asks for a whiteboard:\n\n${args}`,
      "Draw it in Aftermath's side panel with the whiteboard_ tools (aftermath-artifacts). For a flow or an architecture give a diagram, which lays itself out; for ideas, notes in columns under a text each. Use few words on each item and colour only to say something. Read the board with whiteboard_read before you change it: the owner draws on it too. Do not change the project's files. End with a line on what you drew.",
    ].join("\n\n"),
  design: (args) =>
    [
      args === "" ? "The owner wants a design and has not said of what. Ask them in one short question, and draw nothing yet." : `The owner asks for a design:\n\n${args}`,
      "Design it on a canvas in Aftermath's side panel, with the design_ tools (aftermath-artifacts):",
      [
        "- First look at what the project already has: its colours, type, spacing, components and wording. Use them; do not invent a brand.",
        "- Then call design_create with a title and the name of every screen, so the owner sees what is coming. Draw them one by one with design_screen.",
        "- Each screen is one whole, self-contained HTML document at the screen's size, with inline CSS and no network: no CDN, web font or remote image.",
        "- Join the screens as they would work: link a button to the next screen with data-go=\"<screen id>\" (or href=\"<screen id>.html\"). The owner plays the design as a prototype.",
        "- Give the owner two to five tweaks with design_tweak for what they may want to try: the accent, the radius, density, dark mode. Read them in every screen's CSS with a fallback.",
        "- Put another direction or platform on a page of its own with design_page.",
        "- Use real copy and believable data, and draw the states that matter (empty, error, done), not only the happy one.",
        "- If artifact_list shows a design system, read it with system_read and put it on the design with design_use_system before you draw. If the owner asks for one, or the project has its own colours and type, make it with system_create.",
        "- Look at what you drew with design_look and fix what is off before you go on.",
        "- If the owner asks for files (PNG, SVG, PDF, HTML, a zip), make them with design_export: these screens, these pages, or all.",
        "- For the look of one element use design_style; for words everywhere, design_find.",
        "- For a small change to a drawn screen use design_edit. Change only what was asked.",
        "- This is a design, not the implementation: do not change the project's files until the owner asks you to build it.",
        "- End with a line or two on what you drew and what you need decided.",
      ].join("\n"),
    ].join("\n\n"),
};

/** What the agent gets for a sent message: a prompt fill-in's text, when the agent has no command of that name; else null. */
export const promptFillInOf = (text: string, agentCommands: ReadonlyArray<ComposerCommand>): string | null => {
  const command = fillInOf(text, agentCommands, Object.keys(PROMPT_FILL_INS));
  return command === null ? null : (PROMPT_FILL_INS[command.name]?.(command.args) ?? null);
};

/**
 * Agent built-ins whose UI is the CLI's own terminal: never offered (each agent announces some
 * of these under the same names). Nothing else is hidden or renamed.
 */
export const TERMINAL_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "config", "settings", "login", "logout", "exit", "quit", "statusline", "terminal-setup", "vim", "theme",
  "ide", "doctor", "bug", "feedback", "upgrade", "permissions", "allowed-tools", "hooks", "mcp", "agents",
  "plugin", "plugins", "resume", "rewind", "privacy-settings", "release-notes", "install-github-app",
  "migrate-installer", "output-style", "keybindings", "add-dir", "approvals", "remote-control", "desktop",
  "mobile", "extra-usage", "rate-limit-options", "status", "help", "export", "fast", "copy", "tasks",
]);

/**
 * The catalog the composer shows: the agent's own commands unchanged, without the terminal-only
 * built-ins (`terminalOnly`: the agent's own list of those, Claude's `terminal_slash_commands`),
 * then each fill-in the agent has no command of that name for. Grouped in `COMMAND_SOURCES`
 * order, by name within a group.
 */
export const buildCatalog = (
  agentCommands: ReadonlyArray<ComposerCommand>,
  terminalOnly: ReadonlyArray<string> = [],
  /**
   * The fill-ins the server can run now (a runner is registered for each): a fill-in with no
   * runner is never offered, since its text would only reach the agent as a prompt.
   */
  runnable: ReadonlyArray<string> = [],
): ReadonlyArray<ComposerCommand> => {
  const hidden = new Set(terminalOnly);
  const seen = new Set<string>();
  const out: ComposerCommand[] = [];
  for (const c of agentCommands) {
    const name = c.name.replace(/^\//, "");
    if (name === "" || seen.has(name) || hidden.has(name)) continue;
    if (c.source === "builtin" && TERMINAL_ONLY_COMMANDS.has(name)) continue;
    seen.add(name);
    out.push({ ...c, name });
  }
  for (const f of FILL_IN_COMMANDS) if (!seen.has(f.name) && runnable.includes(f.name)) out.push(f);
  const order = (s: CommandSource) => COMMAND_SOURCES.indexOf(s);
  return out.sort((a, b) => order(a.source) - order(b.source) || a.name.localeCompare(b.name));
};

/** True when `name` runs as Aftermath's fill-in in this catalog (the agent has none of its own). */
export const isFillIn = (catalog: ReadonlyArray<ComposerCommand>, name: string): boolean =>
  catalog.some((c) => c.name === name && c.source === "fill-in");

/**
 * Built-ins an agent always has, whatever its session has announced yet: before a chat's first
 * turn, only the disk can be read, and it never names these. A fill-in of one of these names is
 * never offered to that agent (Claude Code's own `/loop` runs in a Claude chat).
 */
export const AGENT_BUILTINS: Readonly<Record<string, ReadonlyArray<ComposerCommand>>> = {
  claude: [
    { name: "loop", description: "Run a prompt or slash command on a recurring interval", argumentHint: "[interval] <prompt>", source: "builtin" },
    { name: "compact", description: "Clear the conversation history but keep a summary in context", argumentHint: "[instructions]", source: "builtin" },
    { name: "review", description: "Review a pull request", argumentHint: "", source: "builtin" },
    { name: "init", description: "Initialize a CLAUDE.md file with codebase documentation", argumentHint: "", source: "builtin" },
  ],
  // Codex's app-server runs these as its own requests (thread/compact/start, review/start).
  codex: [
    { name: "compact", description: "Summarize the conversation to free up context", argumentHint: "", source: "builtin" },
    { name: "review", description: "Review the uncommitted changes, or follow your review instructions", argumentHint: "[instructions]", source: "builtin" },
  ],
};

/**
 * The fill-in a sent message runs, or null when it goes to the agent: its name is one of
 * `runnable` and the agent (`agentCommands`: as announced, else its known built-ins) has no
 * command of that name.
 */
export const fillInOf = (
  text: string,
  agentCommands: ReadonlyArray<ComposerCommand>,
  runnable: ReadonlyArray<string>,
): { readonly name: string; readonly args: string } | null => {
  const command = parseCommand(text);
  if (command === null || !runnable.includes(command.name)) return null;
  if (!FILL_IN_COMMANDS.some((f) => f.name === command.name)) return null;
  return agentCommands.some((c) => c.name.replace(/^\//, "") === command.name) ? null : command;
};

/**
 * Merges a newly announced list into the one kept: a full list replaces it; a `partial` one (names
 * only) keeps the descriptions and sources of the names both have and adds the rest.
 */
export const mergeAnnounced = (
  kept: ReadonlyArray<ComposerCommand>,
  signal: CommandsSignal,
): ReadonlyArray<ComposerCommand> => {
  if (signal.partial !== true) return signal.commands;
  const byName = new Map(kept.map((c) => [c.name, c] as const));
  return signal.commands.map((c) => {
    const old = byName.get(c.name);
    return old === undefined ? c : { ...c, description: old.description || c.description, argumentHint: old.argumentHint || c.argumentHint, source: old.source };
  });
};

// ---------------------------------------------------------------- the composer's text

/**
 * The command query while the owner types one: the text after "/" at the very start of the
 * message, up to the first space; null when the menu should not open (no "/" first, or the name
 * is already followed by a space, so arguments are being typed).
 */
export const commandQuery = (text: string): string | null => {
  const m = /^\/([^\s/]*)$/.exec(text);
  return m === null ? null : m[1]!;
};

/**
 * Ranks `commands` for a query: a name starting with it first, then a name containing it, then a
 * description containing it. "/skills" also lists every skill, a plugin's included, last.
 */
export const filterCommands = (
  commands: ReadonlyArray<ComposerCommand>,
  query: string,
): ReadonlyArray<ComposerCommand> => {
  const q = query.toLowerCase();
  if (q === "") return commands;
  const allSkills = q === "skill" || q === "skills";
  const rank = (c: ComposerCommand): number => {
    const name = c.name.toLowerCase();
    if (name.startsWith(q)) return 0;
    // A plugin's `plugin:skill` also matches on the part after the colon.
    if (name.includes(`:${q}`)) return 1;
    if (name.includes(q)) return 2;
    if (c.description.toLowerCase().includes(q)) return 3;
    if (allSkills && c.source === "skill") return 4;
    return -1;
  };
  return commands
    .map((c, i) => ({ c, r: rank(c), i }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .map((x) => x.c);
};

/** The composer's text once a command is picked: `/name ` (the caret goes after the space). */
export const completeCommand = (command: ComposerCommand): string => `/${command.name} `;

/** A sent message's command: its name and arguments, or null when the message is not one. */
export const parseCommand = (text: string): { readonly name: string; readonly args: string } | null => {
  const m = /^\/([A-Za-z0-9][\w.:-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (m === null) return null;
  return { name: m[1]!, args: (m[2] ?? "").trim() };
};

export const CommandsRpcs = RpcGroup.make(
  /**
   * The chat's catalog: its agent's own commands (as its session last announced them, else read
   * from disk), then the fill-ins it has no command of that name for.
   */
  Rpc.make("ListComposerCommands", {
    payload: { threadId: Schema.String },
    success: CommandCatalog,
    error: Schema.Union([NotFound, DbError]),
  }),
  /**
   * The catalog a chat not started yet would have: what the picked agent loads from the project
   * (null: a project-free chat) and the account (absent: the agent's default) on disk.
   */
  Rpc.make("ListDraftCommands", {
    payload: {
      projectId: Schema.NullOr(Schema.String),
      agent: AgentId,
      accountId: Schema.optionalKey(Schema.String),
    },
    success: CommandCatalog,
    error: Schema.Union([NotFound, DbError]),
  }),
);
