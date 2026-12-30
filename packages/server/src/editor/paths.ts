import { createHash } from "node:crypto";
import { dirname, join, relative, sep } from "node:path";
import { EDITOR_HIDDEN_NAMES, EDITOR_MAX_PATH } from "@aftermath/contracts";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import { AFTERMATH_DIR } from "../workdir.js";

/*
 * The Editor's path safety (2026-12-10). Every path the panel sends is relative to one checkout
 * and resolved here on every call, the way the kernel would (symlinks followed, `fs/physical-path`):
 * it must land inside the checkout's real root, never in its `.git`, and for the project root never
 * in `.aftermath` (the card worktrees: a write there would skip the card's agent-running check).
 */

export interface Checkout {
  /** The checkout's realpath. */
  readonly root: string;
  /** The project root: `.aftermath/` (the card worktrees) is out of bounds. */
  readonly excludeAftermath: boolean;
}

export type Resolved =
  | { readonly ok: true; readonly abs: string; readonly rel: string }
  | { readonly ok: false; readonly why: string };

const GIT_DIR = ".git";
/** On every system: a Mac's volume ignores case, and so does a Windows drive that Linux works on. */
const fold = (s: string): string => s.normalize("NFD").toLowerCase();

/**
 * The shape check alone (no filesystem): relative, `/`-separated, no `.`/`..`/empty parts, no
 * backslash or NUL, no `.git` part, within `EDITOR_MAX_PATH` bytes. `""` is the checkout itself.
 */
export const isWellFormed = (rel: string): boolean => {
  if (rel === "") return true;
  if (rel.startsWith("/") || rel.includes("\0") || rel.includes("\\")) return false;
  if (Buffer.byteLength(rel, "utf8") > EDITOR_MAX_PATH) return false;
  return rel.split("/").every((part) => part !== "" && part !== "." && part !== ".." && fold(part) !== GIT_DIR);
};

/** Background jobs keep their logs in `.aftermath/jobs`. */
const JOB_LOGS_DIR = "jobs";

/**
 * Where `rel` really lands in `co`, or why it may not be touched. `allowRoot`: the checkout itself
 * is a valid answer (listing the top folder); never for a write, rename or delete. `jobLogs`: a
 * background job's own log opens too, though it lies in `.aftermath`; for reading only.
 */
export const resolveIn = (co: Checkout, rel: string, opts: { readonly allowRoot?: boolean; readonly jobLogs?: boolean } = {}): Resolved => {
  if (!isWellFormed(rel)) return { ok: false, why: "Not a path in this checkout" };
  if (rel === "" && opts.allowRoot !== true) return { ok: false, why: "Not a path in this checkout" };
  let abs: string;
  try {
    abs = physicalPath(rel === "" ? co.root : join(co.root, ...rel.split("/")));
  } catch {
    return { ok: false, why: "The path could not be resolved" };
  }
  if (!isInsideDir(co.root, abs)) return { ok: false, why: "The path leads outside this checkout" };
  if (abs === co.root && opts.allowRoot !== true) return { ok: false, why: "Not a path in this checkout" };
  // A symlink may land in `.git` (or `.aftermath`) under another spelling: checked on the real path.
  const inside = relative(co.root, abs);
  if (inside !== "" && inside.split(sep).some((part) => fold(part) === GIT_DIR)) {
    return { ok: false, why: "The repository's .git is not editable here" };
  }
  const jobLog = opts.jobLogs === true && dirname(abs) === join(co.root, AFTERMATH_DIR, JOB_LOGS_DIR) && abs.endsWith(".log");
  if (co.excludeAftermath && !jobLog && isInsideExcluded(join(co.root, AFTERMATH_DIR), abs)) {
    return { ok: false, why: "Card worktrees open from the picker, not from the project root" };
  }
  return { ok: true, abs, rel };
};

/**
 * The directory entry `rel` names, not what it points at (rename and delete act on a symlink
 * itself): its parent folder is resolved as `resolveIn` does, then the last part joined as is.
 */
export const resolveEntry = (co: Checkout, rel: string): Resolved => {
  if (!isWellFormed(rel) || rel === "") return { ok: false, why: "Not a path in this checkout" };
  const parts = rel.split("/");
  const name = parts.pop()!;
  const parent = resolveIn(co, parts.join("/"), { allowRoot: true });
  if (!parent.ok) return parent;
  if (co.excludeAftermath && parent.abs === co.root && fold(name) === fold(AFTERMATH_DIR)) {
    return { ok: false, why: "Card worktrees open from the picker, not from the project root" };
  }
  return { ok: true, abs: join(parent.abs, name), rel };
};

/** Whether the tree and quick open leave a path out (any part is a hidden name). */
export const isHiddenPath = (rel: string): boolean => rel.split("/").some((part) => EDITOR_HIDDEN_NAMES.includes(part));

/** The etag of a file's exact bytes. */
export const etagOf = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 32);

/** Bytes that read as text: no NUL in the first 8 KB and valid UTF-8 throughout. */
export const decodeText = (bytes: Uint8Array): string | null => {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  try {
    // `ignoreBOM`: a BOM stays in the text, so a save writes back the same bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};
