import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";

/** The system's own: every Mac has zsh, and every Linux Aftermath runs on has bash. */
const FALLBACK_SHELL = process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
const SHELLS_FILE = "/etc/shells";

let shellsCache: Promise<ReadonlySet<string>> | undefined;

/** The shells `/etc/shells` lists (read once per process); empty when it cannot be read. */
const listedShells = (): Promise<ReadonlySet<string>> => {
  shellsCache ??= readFile(SHELLS_FILE, "utf8").then(
    (text) =>
      new Set(
        text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "" && !line.startsWith("#")),
      ),
    () => new Set<string>(),
  );
  return shellsCache;
};

const isExecutable = (file: string): Promise<boolean> =>
  access(file, constants.X_OK).then(
    () => true,
    () => false,
  );

/**
 * `$SHELL` when it is absolute, executable and listed in `/etc/shells`; otherwise the system's own.
 * Always a login shell (`-l`), as Terminal.app starts one, so `.zprofile`'s `PATH` applies.
 * Async: no `*Sync` fs call on the request path. `/etc/shells` is read once per process.
 */
export const resolveShell = async (
  env: Record<string, string | undefined>,
): Promise<{ file: string; args: ["-l"] }> => {
  const candidate = env.SHELL;
  const usable =
    candidate !== undefined &&
    isAbsolute(candidate) &&
    (await isExecutable(candidate)) &&
    (await listedShells()).has(candidate);
  return { file: usable && candidate !== undefined ? candidate : FALLBACK_SHELL, args: ["-l"] };
};
