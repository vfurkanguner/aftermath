import { accessSync, constants, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const FALLBACK_SHELL = "/bin/zsh";
const SHELLS_FILE = "/etc/shells";

let shellsCache: ReadonlySet<string> | undefined;

/** The shells `/etc/shells` lists (read once per process); empty when it cannot be read. */
const listedShells = (): ReadonlySet<string> => {
  shellsCache ??= readShells();
  return shellsCache;
};

const readShells = (): ReadonlySet<string> => {
  try {
    return new Set(
      readFileSync(SHELLS_FILE, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.startsWith("#")),
    );
  } catch {
    return new Set();
  }
};

const isExecutable = (file: string): boolean => {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * `$SHELL` when it is absolute, executable and listed in `/etc/shells`; otherwise `/bin/zsh`.
 * Always a login shell (`-l`), as Terminal.app starts one, so `.zprofile`'s `PATH` applies.
 * One `access(2)` per `OpenTerminal`; `/etc/shells` is read once per process.
 */
export const resolveShell = (
  env: Record<string, string | undefined>,
): { file: string; args: ["-l"] } => {
  const candidate = env.SHELL;
  const file =
    candidate !== undefined &&
    isAbsolute(candidate) &&
    isExecutable(candidate) &&
    listedShells().has(candidate)
      ? candidate
      : FALLBACK_SHELL;
  return { file, args: ["-l"] };
};
