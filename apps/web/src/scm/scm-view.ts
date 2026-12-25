import type { ScmBranchHeader, ScmEntry, ScmOperation } from "@aftermath/contracts";
import { changeOfLetter, type FileChange } from "./git-status";

/*
 * Git panel §8 (pure): the Source Control panel's groups, row letters and copy. A file can sit in
 * Staged and Changes at once (staged, then edited again); untracked and conflicted files are their
 * own groups.
 */

export type GroupId = "conflicts" | "staged" | "changes" | "untracked";

export type ScmRow = {
  readonly entry: ScmEntry;
  readonly group: GroupId;
  /** The side its diff is read from. */
  readonly side: "staged" | "unstaged";
  /** One letter: M A D R C T U ?. */
  readonly letter: string;
};

export type ScmGroup = { readonly id: GroupId; readonly title: string; readonly rows: ReadonlyArray<ScmRow> };

export const GROUP_TITLE: Readonly<Record<GroupId, string>> = {
  conflicts: "Merge changes",
  staged: "Staged",
  changes: "Changes",
  untracked: "Untracked",
};

const ORDER: ReadonlyArray<GroupId> = ["conflicts", "staged", "changes", "untracked"];

/** Every non-empty group, in panel order; rows sorted by path. */
export const groupsOf = (entries: ReadonlyArray<ScmEntry>): ReadonlyArray<ScmGroup> => {
  const rows: Record<GroupId, ScmRow[]> = { conflicts: [], staged: [], changes: [], untracked: [] };
  for (const entry of entries) {
    if (entry.kind === "unmerged") rows.conflicts.push({ entry, group: "conflicts", side: "unstaged", letter: "U" });
    else if (entry.kind === "untracked") rows.untracked.push({ entry, group: "untracked", side: "unstaged", letter: "?" });
    else {
      if (entry.x !== ".") rows.staged.push({ entry, group: "staged", side: "staged", letter: entry.x });
      if (entry.y !== ".") rows.changes.push({ entry, group: "changes", side: "unstaged", letter: entry.y });
    }
  }
  return ORDER.filter((id) => rows[id].length > 0).map((id) => ({
    id,
    title: GROUP_TITLE[id],
    rows: [...rows[id]].sort((a, b) => a.entry.path.localeCompare(b.entry.path)),
  }));
};

/**
 * A row's change (UI 11: its letter, word and hue are `CHANGE_LOOK`'s): M/A/D/R/C/T as git says
 * them; an untracked file is U (new), a conflicted one ! (needs a merge).
 */
export const rowChange = (row: ScmRow): FileChange => {
  if (row.group === "untracked") return "untracked";
  if (row.group === "conflicts") return "conflicted";
  return changeOfLetter(row.letter);
};

/**
 * UI v3 Changes (GitSlack.dc.html): one row per file, its box ticked when the whole file is staged
 * (`some`: staged, then edited again). `groups` names every group the file is in, `side` the diff
 * the row opens (the working tree while it has unstaged changes, else the staged one).
 */
export type ScmFileRow = {
  readonly entry: ScmEntry;
  readonly groups: ReadonlyArray<GroupId>;
  readonly change: FileChange;
  readonly staged: "all" | "some" | "none";
  readonly side: "staged" | "unstaged";
};

/** Every changed file once, sorted by path (conflicts first: they need the owner before a commit). */
export const fileRowsOf = (entries: ReadonlyArray<ScmEntry>): ReadonlyArray<ScmFileRow> =>
  entries
    .map((entry): ScmFileRow => {
      if (entry.kind === "unmerged") return { entry, groups: ["conflicts"], change: "conflicted", staged: "none", side: "unstaged" };
      if (entry.kind === "untracked") return { entry, groups: ["untracked"], change: "untracked", staged: "none", side: "unstaged" };
      const x = entry.x !== ".";
      const y = entry.y !== ".";
      const groups: GroupId[] = [...(x ? (["staged"] as const) : []), ...(y ? (["changes"] as const) : [])];
      return {
        entry,
        groups,
        change: changeOfLetter(y ? entry.y : entry.x),
        staged: x && y ? "some" : x ? "all" : "none",
        side: y ? "unstaged" : "staged",
      };
    })
    .sort((a, b) => Number(b.change === "conflicted") - Number(a.change === "conflicted") || a.entry.path.localeCompare(b.entry.path));

/** A path split for display: the folder (dimmed, with its trailing slash) and the file's name. */
export const splitPath = (path: string): { readonly dir: string; readonly name: string } => {
  const i = path.lastIndexOf("/", path.endsWith("/") ? path.length - 2 : path.length);
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
};

/** The single uppercase initial of an author's name (the history's avatar). */
export const initialOf = (name: string): string => (name.trim().match(/\p{L}|\p{N}/u)?.[0] ?? "?").toUpperCase();

/** A stable avatar colour (`--avatar-1..7`) for an author. */
export const avatarIndex = (name: string): number => {
  let h = 0;
  for (const ch of name) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  return (h % 7) + 1;
};

export const stagedCount = (entries: ReadonlyArray<ScmEntry>): number =>
  entries.filter((e) => e.kind !== "untracked" && e.kind !== "unmerged" && e.x !== ".").length;

/** The paths a row's action needs: a staged rename unstages both its paths. */
export const pathsOf = (row: ScmRow): ReadonlyArray<string> =>
  row.group === "staged" && row.entry.origPath !== undefined ? [row.entry.path, row.entry.origPath] : [row.entry.path];

export const rowKey = (row: ScmRow): string => `${row.group}:${row.entry.path}`;

/** `main ↑1 ↓2`, `main (no upstream)`, `detached at 1a2b3c4`, `main · no commits yet`. */
export const headerText = (h: ScmBranchHeader): string => {
  if (h.branch === null) return h.oid === null ? "detached" : `detached at ${h.oid.slice(0, 7)}`;
  if (h.oid === null) return `${h.branch} · no commits yet`;
  if (h.upstream === null) return `${h.branch} · not published`;
  if (h.upstreamGone) return `${h.branch} · upstream ${h.upstream} is gone`;
  const counts = [h.ahead > 0 ? `↑${h.ahead}` : null, h.behind > 0 ? `↓${h.behind}` : null].filter((x) => x !== null);
  return counts.length === 0 ? `${h.branch} → ${h.upstream}` : `${h.branch} → ${h.upstream} ${counts.join(" ")}`;
};

/** UI v3 "Nothing to commit": where the clean branch stands against its upstream. */
export const cleanText = (h: ScmBranchHeader): string => {
  if (h.branch === null) return "The working tree matches HEAD";
  if (h.upstream === null || h.upstreamGone) return `${h.branch} is not published`;
  const remote = h.upstream.split("/")[0] ?? h.upstream;
  if (h.ahead === 0 && h.behind === 0) return `${h.branch} is up to date with ${remote}`;
  const parts = [h.ahead > 0 ? `${h.ahead} to push` : null, h.behind > 0 ? `${h.behind} to pull` : null].filter((x) => x !== null);
  return `${h.branch}: ${parts.join(", ")}`;
};

/** The push button's label: Publish a branch with no upstream. */
export const pushLabel = (h: ScmBranchHeader): string => (h.upstream === null || h.upstreamGone ? "Publish" : "Push");

export const discardConfirmText = (n: number): string =>
  n === 1 ? "Discard the changes to this file? You can undo this." : `Discard the changes to ${n} files? You can undo this.`;

export const switchConfirmText = (queued: number, from: string): string =>
  `${queued} card${queued === 1 ? " is" : "s are"} queued to land on ${from}. They will wait until you switch back.`;

/** The owner message of a failed call (`ScmRefused`), else a generic line. */
export const errorText = (error: unknown): string => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    const e = error as { _tag: unknown; message?: unknown; what?: unknown };
    if (e._tag === "ScmRefused" && typeof e.message === "string") return e.message;
    if (e._tag === "NotFound") return `That ${typeof e.what === "string" ? e.what : "item"} is gone`;
    if (e._tag === "Disconnected") return "Not connected to Aftermath";
  }
  return "Something went wrong";
};

/** "12 s ago", "3 min ago", "2 h ago", or the date. */
export const agoText = (at: number, now: number): string => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return new Date(at).toLocaleDateString();
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "just now", "20 min ago", "2 hours ago", "yesterday", "3 days ago", "last week", "3 weeks ago", or the date. */
export const whenText = (at: number, now: number): string => {
  const ms = Math.max(0, now - at);
  if (ms < MIN) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
  if (ms < DAY) return `${plural(Math.floor(ms / HOUR), "hour")} ago`;
  const days = Math.floor(ms / DAY);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 14) return "last week";
  if (days < 35) return `${Math.floor(days / 7)} weeks ago`;
  return new Date(at).toLocaleDateString();
};

/** A time of GitHub's (ISO) in the same words; "" when it is not one. */
export const whenIso = (iso: string, now: number): string => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? "" : whenText(at, now);
};

/** The remote's name in an upstream (`origin/main` → `origin`). */
export const remoteOf = (h: Pick<ScmBranchHeader, "upstream">): string => h.upstream?.split("/")[0] ?? "origin";

const UNREACHABLE =
  /Could not resolve host(?:name)?:? ?([^\s:;,']+)?|Failed to connect to ([^\s:]+)|connect to host ([^\s:]+)|Couldn't connect to server|Network is (?:unreachable|down)|No route to host|(?:Connection|Operation) timed out|Connection refused|error connecting to ([^\s:]+)/i;
const URL_HOST = /(?:https?|ssh):\/\/(?:[^@/\s']*@)?([^/:\s']+)/i;

/** The host git could not reach, from its own message ("" when it names none); null for any other failure. */
export const offlineHost = (message: string): string | null => {
  const m = UNREACHABLE.exec(message);
  if (m === null) return null;
  return URL_HOST.exec(message)?.[1] ?? m[1] ?? m[2] ?? m[3] ?? m[4] ?? "";
};

export type SyncKind = "merge" | "publish" | "push" | "pull" | "fetch" | "none";
/** The header's third button: what it does now, in two lines, and how many commits it moves. */
export type SyncAction = { readonly kind: SyncKind; readonly title: string; readonly sub: string; readonly up: number; readonly down: number };

const OPERATION: Readonly<Record<ScmOperation, string>> = { merge: "Merge", rebase: "Rebase", "cherry-pick": "Cherry-pick", revert: "Revert" };
export const operationName = (o: ScmOperation): string => OPERATION[o];

/** One button for the branch's next step: finish what is in progress, publish, pull, push, or fetch (pure). */
export const syncAction = (
  h: ScmBranchHeader,
  now: { readonly operation?: ScmOperation | undefined; readonly pushFailed: boolean; readonly offline: boolean; readonly fetched: string | null },
): SyncAction => {
  const none = { up: 0, down: 0 };
  if (now.operation !== undefined) return { kind: "merge", title: `${operationName(now.operation)} in progress`, sub: "Finish it to push", ...none };
  if (h.branch === null) return { kind: "none", title: "No branch", sub: "Check one out to push", ...none };
  if (h.oid === null) return { kind: "none", title: "Nothing to push", sub: "No commits yet", ...none };
  const remote = remoteOf(h);
  if (h.upstream === null || h.upstreamGone) return { kind: "publish", title: "Publish branch", sub: h.upstreamGone ? "Its remote branch is gone" : "Only on this Mac", ...none };
  const fetched = now.offline ? `Can’t reach ${remote}` : now.fetched === null ? "Not fetched yet" : `${now.fetched[0]?.toUpperCase() ?? ""}${now.fetched.slice(1)}`;
  if (now.pushFailed && h.ahead > 0) return { kind: "push", title: `Push ${remote}`, sub: "Last push failed", up: h.ahead, down: 0 };
  if (h.behind > 0) return { kind: "pull", title: `Pull ${remote}`, sub: now.offline ? fetched : plural(h.behind, "new commit"), up: 0, down: h.behind };
  if (h.ahead > 0) return { kind: "push", title: `Push ${remote}`, sub: fetched, up: h.ahead, down: 0 };
  return { kind: "fetch", title: `Fetch ${remote}`, sub: fetched, ...none };
};

/** "Origin has 3 commits you don’t have" and what pulling does to the owner's own. */
export const behindText = (h: Pick<ScmBranchHeader, "ahead" | "behind" | "upstream">): { readonly title: string; readonly text: string } => {
  const remote = remoteOf(h);
  const name = `${remote[0]?.toUpperCase() ?? ""}${remote.slice(1)}`;
  return {
    title: h.behind === 0 ? `${name} has commits you don’t have` : `${name} has ${plural(h.behind, "commit")} you don’t have`,
    text: `Pull ${h.behind === 1 ? "it" : "them"} first, then your ${h.ahead === 1 ? "commit goes" : `${h.ahead} commits go`} on top.`,
  };
};

/** "Can’t reach github.com" and what is safe meanwhile. */
export const offlineText = (host: string, ahead: number): { readonly title: string; readonly text: string } => ({
  title: `Can’t reach ${host === "" ? "the remote" : host}`,
  text: `${ahead === 0 ? "Your work is" : ahead === 1 ? "Your commit is" : `Your ${ahead} commits are`} safe on this Mac. Aftermath tries again when you are back online.`,
});
