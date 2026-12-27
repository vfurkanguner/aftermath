import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

/*
 * Where an agent finds the files it asked for (`design_export`): a folder of their own in the temp
 * dir, which every agent's sandbox may read. The server never writes into the project: the agent
 * copies them there with its own tools, under the chat's own permissions.
 */

const PREFIX = "aftermath-export-";
const KEPT_MS = 24 * 60 * 60_000;

const clearOld = async (root: string, now: number): Promise<void> => {
  for (const name of await readdir(root).catch(() => [] as string[])) {
    if (!name.startsWith(PREFIX)) continue;
    const path = join(root, name);
    const made = await lstat(path).catch(() => null);
    if (made === null || !made.isDirectory() || made.uid !== process.getuid?.() || now - made.mtimeMs < KEPT_MS) continue;
    await rm(path, { recursive: true, force: true }).catch(() => undefined);
  }
};

/** Writes the files (each a plain name) and returns their paths; folders of a day ago go. */
export const exportFolder = async (files: ReadonlyArray<{ readonly name: string; readonly bytes: Uint8Array }>, root = tmpdir(), now = Date.now()): Promise<string[]> => {
  await clearOld(root, now);
  const dir = await realpath(await mkdtemp(join(root, PREFIX)));
  const paths: string[] = [];
  for (const f of files) {
    const { name, ext } = parse(f.name);
    // The disk may take two names for one ("Maße" and "Masse"): the next gets a number.
    for (let n = 1; ; n++) {
      const path = join(dir, n === 1 ? f.name : `${name} ${n}${ext}`);
      const taken = await writeFile(path, f.bytes, { mode: 0o600, flag: "wx" }).then(
        () => false,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
          return true;
        },
      );
      if (taken) continue;
      paths.push(path);
      break;
    }
  }
  return paths;
};
