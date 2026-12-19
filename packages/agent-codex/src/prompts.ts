import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { CommandsSignal, ComposerCommand } from "@aftermath/contracts";

/**
 * AFT-587: Codex's custom prompts (`$CODEX_HOME/prompts/*.md`, shared from `~/.codex/prompts`).
 * Codex's own TUI offers each as `/prompts:<name>` and expands it into the message it sends; the
 * app-server takes plain input, so the adapter expands it the same way before `turn/start`.
 */

export const CODEX_PROMPT_PREFIX = "prompts:";
const MAX_PROMPT_BYTES = 256 * 1024;
const NAME_RE = /^[A-Za-z0-9][\w.-]*$/;

/** The prompts folder of an account (`configDir` is its `CODEX_HOME`; null: the owner's `~/.codex`). */
export const codexPromptsDir = (configDir: string | null, home: string = homedir()): string =>
  join(configDir ?? join(home, ".codex"), "prompts");

interface Prompt {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string;
  readonly body: string;
}

/** A prompt file's frontmatter (`description`, `argument-hint`) and body. Pure: exported for tests. */
export const parsePromptFile = (name: string, text: string): Prompt => {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  const meta = new Map<string, string>();
  if (m !== null) {
    for (const line of m[1]!.split(/\r?\n/)) {
      const kv = /^([\w-]+):\s*(.*)$/.exec(line);
      if (kv !== null) meta.set(kv[1]!.toLowerCase(), kv[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
    }
  }
  const body = m === null ? text : text.slice(m[0].length);
  const firstLine = body.split(/\r?\n/).find((l) => l.trim() !== "")?.trim() ?? "";
  return {
    name,
    description: meta.get("description") ?? firstLine.replace(/^#+\s*/, "").slice(0, 200),
    argumentHint: meta.get("argument-hint") ?? "",
    body,
  };
};

const readPrompts = (dir: string): Prompt[] => {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries
    .filter((f) => f.endsWith(".md") && NAME_RE.test(f.slice(0, -3)))
    .flatMap((f) => {
      try {
        const text = readFileSync(join(dir, f), "utf8");
        return text.length > MAX_PROMPT_BYTES ? [] : [parsePromptFile(f.slice(0, -3), text)];
      } catch {
        return [];
      }
    });
};

/** The folder's prompts as the composer's catalog (Codex names them `/prompts:<name>`). */
export const codexPromptCommands = (dir: string): ReadonlyArray<ComposerCommand> =>
  readPrompts(dir)
    .map((p) => ({ name: `${CODEX_PROMPT_PREFIX}${p.name}`, description: p.description, argumentHint: p.argumentHint, source: "personal" as const }))
    .sort((a, b) => a.name.localeCompare(b.name));

export const codexCommandsSignal = (dir: string): CommandsSignal => ({ type: "commands", commands: codexPromptCommands(dir) });

/** Splits arguments as a shell would for plain words and quotes ("a b" stays one). */
const splitArgs = (args: string): string[] => {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(args); m !== null; m = re.exec(args)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
};

/**
 * A prompt's body with its arguments put in, as Codex does: `$ARGUMENTS` (all of them), `$1`..`$9`
 * (by position), `$NAME` (a `NAME=value` argument), `$$` (a literal `$`). Pure: exported for tests.
 */
export const fillPrompt = (body: string, args: string): string => {
  const words = splitArgs(args);
  const named = new Map<string, string>();
  for (const w of words) {
    const kv = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(w);
    if (kv !== null) named.set(kv[1]!, kv[2]!);
  }
  return body.replace(/\$\$|\$ARGUMENTS|\$([1-9])|\$([A-Z][A-Z0-9_]*)/g, (all, pos: string | undefined, key: string | undefined) => {
    if (all === "$$") return "$";
    if (all === "$ARGUMENTS") return args.trim();
    if (pos !== undefined) return words[Number(pos) - 1] ?? "";
    return named.get(key!) ?? all;
  });
};

/**
 * The message Codex is sent for `text`: a `/prompts:<name> args` expanded from the folder's
 * prompt, anything else unchanged (an unknown prompt too: Codex then answers it as text).
 */
export const expandCodexPrompt = (text: string, dir: string): string => {
  const m = /^\/prompts:([A-Za-z0-9][\w.-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (m === null) return text;
  const prompt = readPrompts(dir).find((p) => p.name === m[1]);
  return prompt === undefined ? text : fillPrompt(prompt.body, m[2] ?? "").trim();
};

/**
 * AFT-587: Codex's own built-ins its app-server runs as requests of their own (its TUI's
 * `/compact` and `/review`), not as a prompt: the message is sent as that request, and its turn's
 * notifications stream as any turn's. `/review` alone reviews the uncommitted changes; with text,
 * the text is the review's instructions. Null: the message is a plain prompt. A message with
 * attachments is always a prompt.
 */
export const codexBuiltinRequest = (
  text: string,
  threadId: string,
  attachments = 0,
): { readonly method: string; readonly params: Record<string, unknown> } | null => {
  if (attachments > 0) return null;
  const m = /^\/(compact|review)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (m === null) return null;
  const args = (m[2] ?? "").trim();
  if (m[1] === "compact") return { method: "thread/compact/start", params: { threadId } };
  return {
    method: "review/start",
    params: { threadId, target: args === "" ? { type: "uncommittedChanges" } : { type: "custom", instructions: args } },
  };
};
