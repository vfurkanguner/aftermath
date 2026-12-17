import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isSessionRel, isTranscriptFile, SAFE_SESSION_ID, transcriptFileName } from "@aftermath/contracts";
import { cliProjectFolderName } from "../sandbox/policy.js";

/*
 * Thread move (spec §Claude session): the session's files leave the source as they are, and land on
 * the target under the folder the CLI derives from the target's cwd, with only each line's top-level
 * `cwd` rewritten. The CLI writes each line with `JSON.stringify`, so writing a line back the same way
 * changes nothing but that field. A line that does not parse is kept byte for byte.
 */

const PROJECTS_DIR = "projects";
const DEFAULT_CONFIG_DIR = (): string => join(homedir(), ".claude");
const FILES_MAX = 10_000;
const DEPTH_MAX = 8;

const configRoot = (configDir: string | null) => join(configDir ?? DEFAULT_CONFIG_DIR(), PROJECTS_DIR);

const isFile = async (path: string) => {
  try {
    return (await lstat(path)).isFile();
  } catch {
    return false;
  }
};

/**
 * Source: the session's files under an account's config dir: the `<sid>` transcript
 * (`transcriptFileName`) and every regular file of the `<sid>/` folder (subagent transcripts, tool
 * results), as `{ rel, path }`. Symlinks are skipped. Empty when the account has no transcript of it.
 */
export const findSessionFiles = async (
  configDir: string | null,
  sessionId: string,
): Promise<ReadonlyArray<{ readonly rel: string; readonly path: string }>> => {
  if (!SAFE_SESSION_ID.test(sessionId)) return [];
  const root = configRoot(configDir);
  let folders: string[];
  try {
    folders = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
  for (const folder of folders) {
    const transcript = join(root, folder, transcriptFileName(sessionId));
    if (!(await isFile(transcript))) continue;
    const files: { rel: string; path: string }[] = [{ rel: transcriptFileName(sessionId), path: transcript }];
    const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
      if (depth > DEPTH_MAX || files.length >= FILES_MAX) return;
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const childRel = `${rel}/${e.name}`;
        if (e.isDirectory()) await walk(join(dir, e.name), childRel, depth + 1);
        else if (e.isFile() && isSessionRel(childRel, sessionId) && files.length < FILES_MAX) files.push({ rel: childRel, path: join(dir, e.name) });
      }
    };
    await walk(join(root, folder, sessionId), sessionId, 1);
    return files;
  }
  return [];
};

/**
 * AFT-584: a worktree moved from `fromCwd` to `toCwd` keeps its chats' sessions: every regular
 * file of the CLI's folder for `fromCwd` is copied (transcripts with their `cwd` rewritten, as a
 * thread move writes them) into the folder for `toCwd`, which `--resume` reads from now on. The old
 * folder is left as it is. Returns how many files were written; 0 when there was no folder.
 */
export const copySessionFolder = async (configDir: string | null, fromCwd: string, toCwd: string): Promise<number> => {
  const from = join(configRoot(configDir), cliProjectFolderName(fromCwd));
  const files: { rel: string; from: string }[] = [];
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (depth > DEPTH_MAX || files.length >= FILES_MAX) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(join(dir, e.name), childRel, depth + 1);
      else if (e.isFile() && files.length < FILES_MAX) files.push({ rel: childRel, from: join(dir, e.name) });
    }
  };
  await walk(from, "", 0);
  if (files.length > 0) await writeSessionFiles(configDir, toCwd, files);
  return files.length;
};

/** One transcript line with its top-level `cwd` (when it has one) set to `cwd`. */
export const rewriteCwdLine = (line: string, cwd: string): string => {
  if (line.trim() === "") return line;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return line;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return line;
  const record = parsed as Record<string, unknown>;
  if (typeof record.cwd !== "string" || record.cwd === cwd) return line;
  record.cwd = cwd;
  return JSON.stringify(record);
};

const rewriteFile = (from: string, to: string, cwd: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const input = createReadStream(from, { encoding: "utf8" });
    const output = createWriteStream(to, { mode: 0o600 });
    const lines = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY });
    let failed = false;
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      input.destroy();
      output.destroy();
      reject(error);
    };
    input.once("error", fail);
    output.once("error", fail);
    lines.on("line", (line) => {
      if (!output.write(`${rewriteCwdLine(line, cwd)}\n`)) {
        lines.pause();
        output.once("drain", () => lines.resume());
      }
    });
    lines.once("close", () => {
      if (failed) return;
      output.end(() => resolve());
    });
  });

/**
 * Target: writes the session's files under `<configDir>/projects/<folder of cwd>/`, transcripts
 * (`isTranscriptFile`) with their `cwd` rewritten, every other file copied. Each file is written beside its
 * place and renamed in, so a resumed turn never reads half a transcript. The CLI shortens folder
 * names over 200 characters with a hash we do not reproduce: such a cwd's resume misses and falls
 * back to a fresh session (the turn's own fallback).
 */
export const writeSessionFiles = async (
  configDir: string | null,
  cwd: string,
  files: ReadonlyArray<{ readonly rel: string; readonly from: string }>,
  /** Receives each file this call made (not one it overwrote), as it is made: what a rollback removes. */
  created: string[] = [],
): Promise<string> => {
  const folder = join(configRoot(configDir), cliProjectFolderName(cwd));
  for (const f of files) {
    const target = join(folder, ...f.rel.split("/"));
    await mkdir(dirname(target), { recursive: true });
    const existed = await isFile(target);
    const temp = `${target}.moving`;
    await rm(temp, { force: true });
    if (isTranscriptFile(f.rel)) await rewriteFile(f.from, temp, cwd);
    else await copyFile(f.from, temp);
    await rename(temp, target);
    if (!existed) created.push(target);
  }
  return folder;
};
