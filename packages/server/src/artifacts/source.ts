import type { Stats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, isAbsolute, join, sep } from "node:path";
import { ARTIFACT_ENTRY, ARTIFACT_MAX_BYTES, ARTIFACT_MAX_FILES, isHtmlPath } from "@aftermath/contracts";
import { isInsideDir, isInsideExcluded, physicalPath } from "../fs/physical-path.js";
import { type Confinement, OPEN_FLAGS, provenAt } from "../media/grants.js";

/*
 * Reads what an agent publishes. The server reads it, outside the agent's sandbox, so the path is
 * confined as a media grant's is: inside the chat's folder, outside its excluded dirs, never through
 * a symlink, each opened file proven to sit where it was found. A page is one HTML file (only that
 * file is taken) or a folder with an `index.html` (the whole folder, without dotfiles and symlinks).
 */

export interface SourceFile {
  /** Relative to the version's folder, with `/`. */
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** A refusal the agent reads. */
export class SourceRefused extends Error {}

export const SOURCE_COPY = {
  outside: "That path is outside this chat's folder. Publish a file or folder inside it, or pass the page as html.",
  missing: "There is no file or folder at that path.",
  notHtml: "path must be an .html file, or a folder with an index.html in it.",
  root: "That is the whole project folder. Put the page and its files in a folder of their own and publish that.",
  noEntry: `The folder has no ${ARTIFACT_ENTRY}.`,
  tooMany: `Too many files: at most ${ARTIFACT_MAX_FILES}.`,
  tooLarge: `Too large: at most ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB in all.`,
  unreadable: (path: string) => `Could not read ${path}.`,
} as const;

const lstatOf = (path: string): Promise<Stats | null> => lstat(path).then((s) => s, () => null);

/** Reads files within one size budget for the whole version. */
const reader = (confinement: Confinement) => {
  let left = ARTIFACT_MAX_BYTES;
  return async (real: string, shown: string): Promise<Uint8Array> => {
    const handle = await open(real, OPEN_FLAGS).catch(() => null);
    if (handle === null) throw new SourceRefused(SOURCE_COPY.unreadable(shown));
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || provenAt(real, stats, confinement) !== "ok") throw new SourceRefused(SOURCE_COPY.unreadable(shown));
      if (stats.size > left) throw new SourceRefused(SOURCE_COPY.tooLarge);
      // Never more than the size checked above, even if the file grows meanwhile.
      const buffer = Buffer.alloc(stats.size);
      let read = 0;
      while (read < buffer.length) {
        const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read);
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      left -= read;
      return buffer.subarray(0, read);
    } finally {
      await handle.close();
    }
  };
};

const filesUnder = async (dir: string): Promise<string[]> => {
  const out: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      // Dotfiles hold settings and secrets, never a page's assets.
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const path = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await visit(path);
      else if (e.isFile()) {
        if (out.length >= ARTIFACT_MAX_FILES) throw new SourceRefused(SOURCE_COPY.tooMany);
        out.push(path);
      }
    }
  };
  await visit("");
  return out;
};

/** `path` as it really is, once it lies where a chat's agent may point. */
const confined = (cwd: string, root: string, excluded: ReadonlyArray<string>, path: string): string => {
  let real: string;
  try {
    // Joined by hand, not `resolve`d: `..` is applied physically, after symlinks.
    real = physicalPath(isAbsolute(path) ? path : `${cwd}${sep}${path}`);
  } catch {
    throw new SourceRefused(SOURCE_COPY.outside);
  }
  if (!isInsideDir(root, real) || excluded.some((dir) => isInsideExcluded(dir, real))) throw new SourceRefused(SOURCE_COPY.outside);
  return real;
};

/** One file at `path`, with a name `kinds` allows. */
export const readOne = async (cwd: string, root: string, excluded: ReadonlyArray<string>, path: string, kinds: RegExp, wrong: string): Promise<Uint8Array> => {
  const real = confined(cwd, root, excluded, path);
  const stats = await lstatOf(real);
  if (stats === null) throw new SourceRefused(SOURCE_COPY.missing);
  if (!stats.isFile() || !kinds.test(real)) throw new SourceRefused(wrong);
  return reader({ roots: [root], excluded })(real, basename(real));
};

/** The files at `path` (relative to `cwd`, or absolute inside `root`, `cwd`'s real path). */
export const readSource = async (cwd: string, root: string, excluded: ReadonlyArray<string>, path: string): Promise<SourceFile[]> => {
  const real = confined(cwd, root, excluded, path);
  const stats = await lstatOf(real);
  if (stats === null) throw new SourceRefused(SOURCE_COPY.missing);
  const read = reader({ roots: [root], excluded });
  if (stats.isFile()) {
    if (!isHtmlPath(real)) throw new SourceRefused(SOURCE_COPY.notHtml);
    return [{ path: ARTIFACT_ENTRY, bytes: await read(real, basename(real)) }];
  }
  if (!stats.isDirectory()) throw new SourceRefused(SOURCE_COPY.notHtml);
  if (real === root) throw new SourceRefused(SOURCE_COPY.root);
  const names = await filesUnder(real);
  if (!names.includes(ARTIFACT_ENTRY)) throw new SourceRefused(SOURCE_COPY.noEntry);
  const files: SourceFile[] = [];
  for (const name of names) files.push({ path: name, bytes: await read(join(real, name), name) });
  return files;
};
