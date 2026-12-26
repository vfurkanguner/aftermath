import { randomBytes } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  EDITOR_HIDDEN_NAMES,
  EDITOR_MAX_DIR_ENTRIES,
  EDITOR_MAX_FILE_BYTES,
  EDITOR_MAX_FILES,
  EDITOR_VIEWED,
  EDITOR_VIEWED_MAX_BYTES,
  type EditorDirEntry,
  type EditorFile,
  EditorRefused,
} from "@aftermath/contracts";
import { moveToTrash } from "../git/scm/scm-service.js";
import { type Checkout, decodeText, etagOf, isHiddenPath, type Resolved, resolveEntry, resolveIn } from "./paths.js";

/*
 * The Editor's file operations (2026-12-10) on one checkout. Plain promises that reject with
 * `EditorRefused` (owner copy, no absolute paths); the handler wraps them in Effects.
 */

export const refused = (reason: EditorRefused["reason"], message: string) => new EditorRefused({ reason, message });

const codeOf = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e ? String((e as { code: unknown }).code) : undefined;

const must = (r: Resolved): string => {
  if (!r.ok) throw refused("bad-path", r.why);
  return r.abs;
};

const exists = async (abs: string): Promise<boolean> => {
  try {
    await lstat(abs);
    return true;
  } catch {
    return false;
  }
};

const io = (what: string) => (e: unknown): never => {
  if (e instanceof EditorRefused) throw e;
  const code = codeOf(e);
  if (code === "ENOENT") throw refused("not-found", `${what}: it is not there any more`);
  if (code === "EEXIST" || code === "ENOTEMPTY") throw refused("exists", `${what}: something with that name is already there`);
  if (code === "EACCES" || code === "EPERM") throw refused("io", `${what}: permission denied`);
  if (code === "EISDIR") throw refused("io", `${what}: that is a folder`);
  throw refused("io", `${what} failed`);
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** One folder's entries, folders first; hidden names left out; `ignored` filters the rest. */
export const listDir = async (
  co: Checkout,
  rel: string,
  ignored: (paths: ReadonlyArray<string>) => Promise<ReadonlySet<string>>,
): Promise<{ entries: EditorDirEntry[]; truncated: boolean }> => {
  const abs = must(resolveIn(co, rel, { allowRoot: true }));
  const dirents = await readdir(abs, { withFileTypes: true }).catch(io("Listing the folder"));
  const entries: EditorDirEntry[] = [];
  for (const d of dirents) {
    if (EDITOR_HIDDEN_NAMES.includes(d.name)) continue;
    const path = rel === "" ? d.name : `${rel}/${d.name}`;
    let kind: "file" | "dir" | null = d.isDirectory() ? "dir" : d.isFile() ? "file" : null;
    if (d.isSymbolicLink()) {
      // Shown as what it points at; one that escapes the checkout is refused when opened.
      kind = await stat(join(abs, d.name)).then(
        (s) => (s.isDirectory() ? "dir" : s.isFile() ? "file" : null),
        () => null,
      );
    }
    if (kind !== null) entries.push({ name: d.name, path, kind });
  }
  const drop = entries.length === 0 ? new Set<string>() : await ignored(entries.map((e) => e.path));
  const shown = entries
    .filter((e) => !drop.has(e.path))
    .sort((a, b) => (a.kind === b.kind ? collator.compare(a.name, b.name) : a.kind === "dir" ? -1 : 1));
  return { entries: shown.slice(0, EDITOR_MAX_DIR_ENTRIES), truncated: shown.length > EDITOR_MAX_DIR_ENTRIES };
};

/** Every file under the checkout, walked (a checkout git cannot list): hidden names skipped, capped. */
export const walkFiles = async (co: Checkout): Promise<{ paths: string[]; truncated: boolean }> => {
  const paths: string[] = [];
  const queue: string[] = [""];
  while (queue.length > 0) {
    const rel = queue.shift()!;
    const r = resolveIn(co, rel, { allowRoot: true });
    if (!r.ok) continue;
    const dirents = await readdir(r.abs, { withFileTypes: true }).catch(() => []);
    for (const d of dirents) {
      if (EDITOR_HIDDEN_NAMES.includes(d.name)) continue;
      const path = rel === "" ? d.name : `${rel}/${d.name}`;
      if (d.isDirectory()) queue.push(path);
      else if (d.isFile()) {
        paths.push(path);
        if (paths.length > EDITOR_MAX_FILES) return { paths: paths.slice(0, EDITOR_MAX_FILES), truncated: true };
      }
    }
  }
  return { paths, truncated: false };
};

/** `git ls-files` output for quick open: hidden names and git's untracked-folder entries left out. */
export const filterListed = (listed: ReadonlyArray<string>): { paths: string[]; truncated: boolean } => {
  const seen = new Set<string>();
  for (const p of listed) {
    if (p === "" || p.endsWith("/") || isHiddenPath(p)) continue;
    seen.add(p);
  }
  const paths = [...seen];
  return { paths: paths.slice(0, EDITOR_MAX_FILES), truncated: paths.length > EDITOR_MAX_FILES };
};

export const readEditorFile = async (co: Checkout, rel: string): Promise<EditorFile> => {
  const abs = must(resolveIn(co, rel, { jobLogs: true }));
  const st = await stat(abs).catch(io("Opening the file"));
  if (!st.isFile()) throw refused("io", "Opening the file: that is not a file");
  if (st.size > EDITOR_MAX_FILE_BYTES) return { kind: "too-large", size: st.size };
  const bytes = await readFile(abs).catch(io("Opening the file"));
  if (bytes.length > EDITOR_MAX_FILE_BYTES) return { kind: "too-large", size: bytes.length };
  const etag = etagOf(bytes);
  const text = decodeText(bytes);
  return text === null ? { kind: "binary", etag, size: bytes.length } : { kind: "text", content: text, etag, size: bytes.length };
};

/** A file the Editor shows as what it is (a PDF, a spreadsheet), whole. */
export const readEditorBytes = async (co: Checkout, rel: string): Promise<Uint8Array> => {
  const abs = must(resolveIn(co, rel));
  if (!EDITOR_VIEWED.test(abs)) throw refused("io", "Opening the file: it is not one the editor shows");
  const st = await stat(abs).catch(io("Opening the file"));
  if (!st.isFile()) throw refused("io", "Opening the file: that is not a file");
  if (st.size > EDITOR_VIEWED_MAX_BYTES) throw refused("too-large", "The file is too large to show here");
  return readFile(abs).catch(io("Opening the file"));
};

/** The etag of the file now, or null when it is gone (or no longer a file). */
export const currentEtag = async (abs: string): Promise<string | null> => {
  try {
    const st = await stat(abs);
    if (!st.isFile() || st.size > EDITOR_MAX_FILE_BYTES) return st.isFile() ? `size:${st.size}:${st.mtimeMs}` : null;
    return etagOf(await readFile(abs));
  } catch {
    return null;
  }
};

/**
 * Saves the whole file. `ifMatch` null: a new file (`exists` if there is one). Otherwise the
 * file's bytes must still have that etag (`conflict`). Written to a temp file beside it and renamed
 * over it (the mode kept), so a watcher never sees half a file.
 */
export const writeEditorFile = async (co: Checkout, rel: string, content: string, ifMatch: string | null): Promise<string> => {
  const abs = must(resolveIn(co, rel));
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length > EDITOR_MAX_FILE_BYTES) throw refused("too-large", "The file is too large to save from the editor");
  if (ifMatch === null) {
    await writeFile(abs, bytes, { flag: "wx" }).catch(io("Creating the file"));
    return etagOf(bytes);
  }
  const st = await stat(abs).catch(() => null);
  if (st === null) throw refused("conflict", "The file was deleted on disk");
  if (!st.isFile()) throw refused("io", "Saving: that is not a file");
  const now = await readFile(abs).catch(io("Saving"));
  const nowText = decodeText(now);
  if (etagOf(now) !== ifMatch) throw refused("conflict", "The file changed on disk since it was opened");
  if (nowText === null) throw refused("binary", "A binary file is not saved from the editor");
  // Beside the file (a rename never crosses volumes), its name capped well under NAME_MAX.
  const tmp = join(dirname(abs), `.${basename(abs).slice(0, 100)}.aftermath-${randomBytes(6).toString("hex")}.tmp`);
  try {
    const handle = await open(tmp, "wx", 0o600);
    try {
      // The file's own mode, exactly: `open`'s mode would have the umask taken off it.
      await handle.chmod(st.mode & 0o7777);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // The etag again, right before the rename: an agent write during the temp file's write is a
    // conflict too. Agents do not take the engine's git lock, so a write in the instant between
    // this check and the rename can still be lost; the window is now that instant, not the whole save.
    if ((await currentEtag(abs)) !== ifMatch) throw refused("conflict", "The file changed on disk since it was opened");
    await rename(tmp, abs);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => undefined);
    io("Saving")(e);
  }
  return etagOf(bytes);
};

export const createEntry = async (co: Checkout, rel: string, kind: "file" | "dir"): Promise<void> => {
  const abs = must(resolveEntry(co, rel));
  if (await exists(abs)) throw refused("exists", "Something with that name is already there");
  if (kind === "dir") await mkdir(abs).catch(io("Creating the folder"));
  else await writeFile(abs, "", { flag: "wx" }).catch(io("Creating the file"));
};

export const renameEntry = async (co: Checkout, from: string, to: string): Promise<void> => {
  // The entry itself, not what a symlink points at: its parent folder is what must resolve inside.
  const src = must(resolveEntry(co, from));
  const dst = must(resolveEntry(co, to));
  if (await exists(dst)) throw refused("exists", "Something with that name is already there");
  await rename(src, dst).catch(io("Renaming"));
};

export const deleteEntry = async (co: Checkout, rel: string): Promise<void> => {
  const abs = must(resolveEntry(co, rel));
  if (!(await exists(abs))) throw refused("not-found", "It is not there any more");
  await moveToTrash(abs, { strict: true }).catch(io("Moving to the Trash"));
};
