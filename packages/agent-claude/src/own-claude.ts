import { accessSync, constants, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/*
 * The owner's own Claude Code, as Anthropic's native installer keeps it: `~/.local/bin/claude`, a
 * link to `~/.local/share/claude/versions/<version>`. Only that layout counts: the version is read
 * off the path (nothing is run), and a wrapper script, a shim or an npm copy is never picked.
 */

const LINK = ".local/bin/claude";
const VERSIONS = ".local/share/claude/versions";

type Version = readonly [number, number, number];
const parse = (text: string): Version | null => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
};

/**
 * The owner's `claude` when it is newer than `bundled` within the same minor line (2.1.x): the
 * SDK speaks to it over a protocol tested with the bundled one, so a bigger step waits for the
 * app's own update. Null otherwise.
 */
export const newerOwnClaude = (home: string, bundled: string | null): string | null => {
  const shipped = bundled === null ? null : parse(bundled);
  if (shipped === null) return null;
  try {
    const path = realpathSync(join(home, LINK));
    if (dirname(path) !== realpathSync(join(home, VERSIONS))) return null;
    const own = parse(basename(path));
    if (own === null || own[0] !== shipped[0] || own[1] !== shipped[1] || own[2] <= shipped[2]) return null;
    accessSync(path, constants.X_OK);
    return path;
  } catch {
    return null;
  }
};
