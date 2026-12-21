import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Effect } from "effect";
import { MASK_MIN_CHARS, maskSecrets } from "./environment.js";

/**
 * AFT-615: the text files a harness run left on disk (a suite's output folder in the card's
 * worktree, its kept report) with the project's secrets masked in place, as `maskSecretsDeep`
 * masks the run's outcome. A fix agent reads `error-context.md` and the records there, so a
 * secret a failing test printed would otherwise reach its transcript. Binary files (screenshots,
 * traces, zipped data inside an HTML report) are left as they are.
 */

/** The file types masked: the text a test runner writes. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  ".md",
  ".txt",
  ".log",
  ".json",
  ".jsonl",
  ".ndjson",
  ".xml",
  ".html",
  ".htm",
  ".yaml",
  ".yml",
  ".csv",
]);
/** A file larger than this is skipped (a runner's text output is far smaller). */
const MAX_FILE_BYTES = 32 * 1024 * 1024;
/** How deep the walk goes below each root. */
const MAX_DEPTH = 8;

const walk = async (dir: string, depth: number, out: string[]): Promise<void> => {
  if (depth > MAX_DEPTH) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await walk(path, depth + 1, out);
    else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) out.push(path);
  }
};

/** Masks the secrets in every text file under `roots` (missing roots skipped). Returns the files changed. Never fails. */
export const maskSecretFiles = (roots: ReadonlyArray<string>, secrets: ReadonlyArray<string>): Effect.Effect<number> =>
  !secrets.some((s) => s.length >= MASK_MIN_CHARS)
    ? Effect.succeed(0)
    : Effect.promise(async () => {
        const files: string[] = [];
        for (const root of new Set(roots)) await walk(root, 0, files);
        let changed = 0;
        for (const file of files) {
          try {
            if ((await stat(file)).size > MAX_FILE_BYTES) continue;
            const text = await readFile(file, "utf8");
            const masked = maskSecrets(text, secrets);
            if (masked === text) continue;
            await writeFile(file, masked);
            changed++;
          } catch {
            // A file that cannot be read or written is left as is.
          }
        }
        return changed;
      }).pipe(Effect.catchCause(() => Effect.succeed(0)));
