import type { ScmBranchHeader, ScmEntry } from "@aftermath/contracts";

/*
 * Git panel §3: `git status --porcelain=v2 -z --branch` parsed (pure). Records are NUL-terminated;
 * a rename/copy (`2`) record is followed by its original path as one more NUL-terminated field.
 * The app's own `.aftermath/` (card worktrees) is never an entry. Unknown record kinds are skipped.
 */

const AFTERMATH_ENTRY = ".aftermath";

export type ParsedStatus = {
  readonly header: ScmBranchHeader;
  readonly entries: ReadonlyArray<ScmEntry>;
  /** True when more than `max` entries were seen (the rest dropped). */
  readonly truncated: boolean;
};

const isAppPath = (path: string): boolean => path === AFTERMATH_ENTRY || path.startsWith(`${AFTERMATH_ENTRY}/`);

/** Splits off the first `n` space-separated fields; the rest (a path, spaces kept) is the last. */
const fields = (line: string, n: number): string[] | null => {
  const out: string[] = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const sp = line.indexOf(" ", at);
    if (sp === -1) return null;
    out.push(line.slice(at, sp));
    at = sp + 1;
  }
  out.push(line.slice(at));
  return out;
};

const AB = /^\+(\d+) -(\d+)$/;

export const parsePorcelainV2 = (out: string, max = Number.POSITIVE_INFINITY): ParsedStatus => {
  const records = out.split("\0");
  let oid: string | null = null;
  let head: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let abKnown = false;
  const entries: ScmEntry[] = [];
  let truncated = false;
  const push = (e: ScmEntry) => {
    if (isAppPath(e.path)) return;
    if (entries.length >= max) {
      truncated = true;
      return;
    }
    entries.push(e);
  };
  for (let i = 0; i < records.length; i++) {
    const rec = records[i] ?? "";
    if (rec === "") continue;
    const kind = rec[0];
    if (kind === "#") {
      const [, key, ...rest] = rec.split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") oid = value === "(initial)" ? null : value;
      else if (key === "branch.head") head = value === "(detached)" ? null : value;
      else if (key === "branch.upstream") upstream = value;
      else if (key === "branch.ab") {
        const m = AB.exec(value);
        if (m !== null) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
          abKnown = true;
        }
      }
      continue;
    }
    if (kind === "1") {
      const f = fields(rec, 8);
      if (f === null) continue;
      const xy = f[1] ?? "..";
      push({ path: f[8] ?? "", x: xy[0] ?? ".", y: xy[1] ?? ".", kind: "ordinary", submodule: (f[2] ?? "N").startsWith("S") });
      continue;
    }
    if (kind === "2") {
      const f = fields(rec, 9);
      const orig = records[i + 1];
      i += 1;
      if (f === null || orig === undefined) continue;
      const xy = f[1] ?? "..";
      push({
        path: f[9] ?? "",
        origPath: orig,
        x: xy[0] ?? ".",
        y: xy[1] ?? ".",
        kind: "renamed",
        submodule: (f[2] ?? "N").startsWith("S"),
      });
      continue;
    }
    if (kind === "u") {
      const f = fields(rec, 10);
      if (f === null) continue;
      const xy = f[1] ?? "UU";
      push({ path: f[10] ?? "", x: xy[0] ?? "U", y: xy[1] ?? "U", kind: "unmerged", submodule: (f[2] ?? "N").startsWith("S") });
      continue;
    }
    if (kind === "?") {
      const path = rec.slice(2);
      // An untracked directory (a nested repo) reads `dir/`: kept as one entry.
      push({ path, x: "?", y: "?", kind: "untracked", submodule: false });
    }
  }
  return {
    header: {
      oid,
      branch: head,
      upstream,
      ahead: abKnown ? ahead : 0,
      behind: abKnown ? behind : 0,
      // `branch.upstream` without `branch.ab`: the upstream's ref is gone.
      upstreamGone: upstream !== null && !abKnown,
    },
    entries,
    truncated,
  };
};
