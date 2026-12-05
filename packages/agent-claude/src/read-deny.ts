import type { SandboxPolicy } from "@aftermath/contracts";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

/**
 * C0 §2 "Reads", the file tools: the SDK's `filesystem.denyRead` binds sandboxed commands (Bash);
 * Read, Grep and Glob run in the CLI itself, outside that sandbox, and the approval gate allows
 * read-only tools outright. So on a sandboxed thread a PreToolUse hook refuses a file tool whose
 * target is inside a `denyRead` path and not inside an `allowRead` one, and a search (Grep, Glob)
 * whose root holds a `denyRead` path (it would walk into it), whatever the CLI does on its own.
 */
export const READ_DENY_TOOLS = ["Read", "Grep", "Glob"] as const;
export const READ_DENY_MATCHER = READ_DENY_TOOLS.join("|");

export const READ_DENIED_MESSAGE =
  "This location holds credentials or Aftermath's own data, so this sandboxed chat cannot read it. Work without it.";

const SEP = "/";
const ROOT = "/";
const SEARCH_TOOLS: ReadonlySet<string> = new Set(["Grep", "Glob"]);

/** APFS compares names case-insensitively: compare folded, as the server's policy does. */
const fold = (path: string): string => path.normalize("NFC").toLowerCase();

const atOrUnder = (path: string, root: string): boolean => {
  const p = fold(path);
  const r = fold(root);
  return p === r || p.startsWith(r === ROOT ? ROOT : `${r}${SEP}`);
};

/** `realpath`, through the nearest existing ancestor for a path that does not exist (yet). */
const realOrSelf = (path: string): string => {
  let head = path;
  const tail: string[] = [];
  while (head !== ROOT && head !== "") {
    try {
      if (lstatSync(head, { throwIfNoEntry: false }) !== undefined) return join(realpathSync.native(head), ...tail);
    } catch {
      // unreadable: keep going up
    }
    tail.unshift(basename(head));
    head = dirname(head);
  }
  return path;
};

/** The path a file tool's input names (Read: `file_path`; Grep/Glob: `path`, default the cwd). */
const targetOf = (toolName: string, input: unknown, cwd: string): string | null => {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const raw = toolName === "Read" ? record.file_path : record.path;
  if (raw === undefined || raw === null || raw === "") return toolName === "Read" ? null : cwd;
  if (typeof raw !== "string") return null;
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
};

/**
 * True when the file tool call must be refused under `policy` (see the module note). A call
 * whose target cannot be read from its input is refused (fail closed); any other tool is not.
 */
export const fileToolReadDenied = (
  toolName: string,
  input: unknown,
  cwd: string,
  policy: Pick<SandboxPolicy, "denyRead" | "allowRead">,
): boolean => {
  if (!(READ_DENY_TOOLS as ReadonlyArray<string>).includes(toolName)) return false;
  if (policy.denyRead.length === 0) return false;
  const target = targetOf(toolName, input, cwd);
  if (target === null) return true;
  const spellings = [...new Set([target, realOrSelf(target)])];
  const allowed = (p: string) => policy.allowRead.some((a) => atOrUnder(p, a));
  // Inside a denied path and not re-allowed.
  if (spellings.some((p) => policy.denyRead.some((d) => atOrUnder(p, d)) && !allowed(p))) return true;
  // A search rooted above a denied path would walk into it.
  if (SEARCH_TOOLS.has(toolName)) {
    return spellings.some((p) => policy.denyRead.some((d) => atOrUnder(d, p)));
  }
  return false;
};
