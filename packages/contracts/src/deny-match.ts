/**
 * AFT-611: Aftermath's own reading of a turn's deny rules (`turnDenyRules`), for the agents whose
 * CLI takes no Claude Code permission rules (Codex, ACP agents): the server's gate refuses an ask
 * one of them denies before anything else decides it. It follows Claude Code's documented match:
 * `Tool` alone denies the tool; `Bash(spec)` matches a whole command (each part of a `&&`, `||`,
 * `;` or `|` chain on its own) where `*` is any text; `Read(glob)` / `Edit(glob)` match the file
 * (`//` an absolute path, `**` any folders, `*` any text within a name; a relative glob matches
 * under any folder).
 */

const RULE = /^([A-Za-z][A-Za-z0-9_-]*)(?:\((.+)\))?$/s;

const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

const commandPattern = (spec: string): RegExp => new RegExp(`^${escape(spec).replace(/\*/g, ".*")}$`, "s");

const globPattern = (spec: string): RegExp => {
  const absolute = spec.startsWith("//");
  const body = escape(absolute ? spec.slice(1) : spec.replace(/^\.\//, ""))
    .replace(/\*\*\//g, "\u0000")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, "(?:.*/)?")
    .replace(/\u0001/g, ".*");
  return new RegExp(absolute ? `^${body}$` : `(?:^|/)${body}$`, "s");
};

/** The parts of a shell command line a rule is matched against, one by one. */
export const commandParts = (command: string): ReadonlyArray<string> =>
  command
    .split(/&&|\|\||;|\||\n/)
    .map((part) => part.trim())
    .filter((part) => part !== "");

/** The tools a rule's file glob covers, by the rule's own tool. */
const FILE_TOOLS: Readonly<Record<string, ReadonlyArray<string>>> = {
  Read: ["Read", "Grep", "Glob", "NotebookRead"],
  Edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
};

const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const commandOf = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const command = (input as Record<string, unknown>)["command"];
  if (Array.isArray(command)) return command.filter((p): p is string => typeof p === "string").join(" ");
  return str(command);
};

const filePathOf = (input: unknown): string | undefined => {
  if (typeof input !== "object" || input === null) return undefined;
  const record = input as Record<string, unknown>;
  return str(record["file_path"]) ?? str(record["notebook_path"]) ?? str(record["path"]);
};

/** The first rule that denies this call, or null. */
export const deniedBy = (rules: ReadonlyArray<string>, toolName: string, input: unknown): string | null => {
  for (const rule of rules) {
    const m = RULE.exec(rule);
    if (m === null) continue;
    const [, tool, spec] = m;
    if (spec === undefined) {
      if (tool === toolName) return rule;
      continue;
    }
    if (tool === "Bash" && toolName === "Bash") {
      const command = commandOf(input);
      if (command === undefined) continue;
      const pattern = commandPattern(spec);
      if (commandParts(command).some((part) => pattern.test(part))) return rule;
      continue;
    }
    if (FILE_TOOLS[tool!]?.includes(toolName) === true) {
      const path = filePathOf(input);
      if (path !== undefined && globPattern(spec).test(path)) return rule;
    }
  }
  return null;
};

/** What the agent is told when a deny rule refuses a call. */
export const denyRuleMessage = (rule: string): string =>
  `Aftermath's deny rule ${rule} refuses this: it cannot be undone. Do it another way or ask the owner.`;
