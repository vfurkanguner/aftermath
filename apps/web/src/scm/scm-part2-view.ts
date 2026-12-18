import {
  type LineSelection,
  type ParsedPatch,
  type RenderedSide,
  type ScmLaneSegment,
  type ScmPr,
  selectionBetween,
} from "@aftermath/contracts";

/*
 * Git panel part 2 (pure): the panel's selection mapping, conflict regions, PR copy and graph
 * geometry. Spec `2026-12-07-git-panel-part-2-design.md`.
 */

// ---------------------------------------------------------------------------------------------
// S4: a rendered range → the changed lines it covers.
// ---------------------------------------------------------------------------------------------

/** `@pierre/diffs`' `SelectedLineRange`, as the panel receives it. */
export type RenderedRange = {
  readonly start: number;
  readonly side?: RenderedSide;
  readonly end: number;
  readonly endSide?: RenderedSide;
};

export const linesOfRange = (patch: ParsedPatch, range: RenderedRange): LineSelection =>
  selectionBetween(
    patch,
    { line: range.start, side: range.side ?? "additions" },
    { line: range.end, side: range.endSide ?? range.side ?? "additions" },
  );

export const linesLabel = (s: LineSelection): string => {
  const n = s.old.length + s.new.length;
  return `${n} line${n === 1 ? "" : "s"}`;
};

// ---------------------------------------------------------------------------------------------
// S8: conflict regions of a file with markers.
// ---------------------------------------------------------------------------------------------

export type ConflictChoice = "ours" | "theirs" | "both";

export type Segment =
  | { readonly kind: "text"; readonly lines: ReadonlyArray<string> }
  | {
      readonly kind: "conflict";
      readonly ours: ReadonlyArray<string>;
      readonly base: ReadonlyArray<string> | null;
      readonly theirs: ReadonlyArray<string>;
      readonly oursLabel: string;
      readonly theirsLabel: string;
    };

/** Splits a file into plain text and conflict regions (`<<<<<<<`, optional `|||||||`, `=======`, `>>>>>>>`). */
export const parseConflicts = (text: string): Segment[] => {
  const lines = text.split("\n");
  const out: Segment[] = [];
  let plain: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.startsWith("<<<<<<<")) {
      plain.push(line);
      i += 1;
      continue;
    }
    const ours: string[] = [];
    let base: string[] | null = null;
    const theirs: string[] = [];
    let j = i + 1;
    let part: "ours" | "base" | "theirs" = "ours";
    let closed = false;
    let theirsLabel = "";
    for (; j < lines.length; j += 1) {
      const l = lines[j] ?? "";
      if (part === "ours" && l.startsWith("|||||||")) {
        part = "base";
        base = [];
      } else if (part !== "theirs" && l === "=======") part = "theirs";
      else if (part === "theirs" && l.startsWith(">>>>>>>")) {
        theirsLabel = l.slice(7).trim();
        closed = true;
        break;
      } else if (part === "ours") ours.push(l);
      else if (part === "base") base?.push(l);
      else theirs.push(l);
    }
    if (!closed) {
      // Not a well-formed region: plain text.
      plain.push(line);
      i += 1;
      continue;
    }
    if (plain.length > 0) out.push({ kind: "text", lines: plain });
    plain = [];
    out.push({ kind: "conflict", ours, base, theirs, oursLabel: line.slice(7).trim(), theirsLabel });
    i = j + 1;
  }
  if (plain.length > 0) out.push({ kind: "text", lines: plain });
  return out;
};

/** The file with each region resolved as chosen; an unchosen region keeps its markers. */
export const resolveSegments = (segments: ReadonlyArray<Segment>, choices: ReadonlyArray<ConflictChoice | null>): string => {
  const lines: string[] = [];
  let k = 0;
  for (const s of segments) {
    if (s.kind === "text") {
      lines.push(...s.lines);
      continue;
    }
    const choice = choices[k] ?? null;
    k += 1;
    if (choice === "ours") lines.push(...s.ours);
    else if (choice === "theirs") lines.push(...s.theirs);
    else if (choice === "both") lines.push(...s.ours, ...s.theirs);
    else {
      lines.push(`<<<<<<< ${s.oursLabel}`.trimEnd(), ...s.ours);
      if (s.base !== null) lines.push("|||||||", ...s.base);
      lines.push("=======", ...s.theirs, `>>>>>>> ${s.theirsLabel}`.trimEnd());
    }
  }
  return lines.join("\n");
};

export const conflictCount = (segments: ReadonlyArray<Segment>): number => segments.filter((s) => s.kind === "conflict").length;

export const hasMarkers = (text: string): boolean => /^(?:<{7}|>{7})(?: |$)/m.test(text);

/**
 * The whole-file and per-region side names. During a rebase git's "ours" is the upstream being
 * rebased onto and "theirs" is the owner's commit being replayed, so plain Ours/Theirs would
 * read backwards there.
 */
export const conflictSideLabels = (
  operation: string | null,
): { readonly takeOurs: string; readonly takeTheirs: string; readonly ours: string; readonly theirs: string } =>
  operation === "rebase"
    ? { takeOurs: "Keep upstream", takeTheirs: "Keep my commit", ours: "Upstream", theirs: "My commit" }
    : { takeOurs: "Take ours", takeTheirs: "Take theirs", ours: "Ours", theirs: "Theirs" };

const checkoutName = (where: { readonly kind: "project" } | { readonly kind: "card"; readonly title: string | null }): string =>
  where.kind === "project" ? "The project checkout" : where.title !== null && where.title !== "" ? `The worktree of card “${where.title}”` : "A card's worktree";

/** The card the "Ask an agent" button opens. `where`: whose checkout stopped (the panel's target). */
export const conflictCardText = (
  state: {
    readonly operation: string | null;
    readonly otherSha: string | null;
    readonly otherLabel: string | null;
    readonly branch: string | null;
    readonly files: ReadonlyArray<{ readonly path: string }>;
  },
  where: { readonly kind: "project" } | { readonly kind: "card"; readonly title: string | null } = { kind: "project" },
): { readonly title: string; readonly description: string } => {
  const other = state.otherLabel ?? state.otherSha?.slice(0, 7) ?? "the other side";
  const into = state.branch ?? "the current branch";
  const files = state.files.map((f) => `- \`${f.path}\``).join("\n");
  const how =
    state.otherSha === null
      ? "Bring the same change into this worktree's branch"
      : `In this worktree, merge \`${state.otherSha}\` (git merge ${state.otherSha})`;
  return {
    title: `Resolve conflicts: ${other} into ${into}`.slice(0, 200),
    description: [
      `${checkoutName(where)} stopped on a ${state.operation ?? "merge"} conflict: ${other} into ${into}.`,
      "",
      "Conflicted files:",
      files,
      "",
      `${how} and resolve every conflict so both sides' intent is kept. Run the tests that cover these files. The merge queue lands the result; the owner's checkout is left as it is.`,
    ].join("\n"),
  };
};

// ---------------------------------------------------------------------------------------------
// S5: the PR card's copy.
// ---------------------------------------------------------------------------------------------

export type ChecksSummary = {
  readonly pass: number;
  readonly fail: number;
  readonly pending: number;
  readonly total: number;
  /** gh could not fetch the checks: unknown, not "none". */
  readonly unavailable?: boolean;
};

export const checksSummary = (pr: Extract<ScmPr, { state: "pr" }>): ChecksSummary => {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  for (const c of pr.checks) {
    if (c.bucket === "pass" || c.bucket === "success") pass += 1;
    else if (c.bucket === "fail" || c.bucket === "cancel" || c.bucket === "failure") fail += 1;
    else if (c.bucket === "pending") pending += 1;
  }
  return { pass, fail, pending, total: pr.checks.length, unavailable: pr.checksUnavailable === true };
};

export const prStateText = (pr: Extract<ScmPr, { state: "pr" }>): string => {
  if (pr.prState === "MERGED") return "Merged";
  if (pr.prState === "CLOSED") return "Closed";
  if (pr.isDraft) return "Draft";
  if (pr.reviewDecision === "APPROVED") return "Approved";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "Changes requested";
  return "Open";
};

/** UI 2: the PR state badge's tone. */
export const prStateTone = (pr: Extract<ScmPr, { state: "pr" }>): "success" | "danger" | "neutral" | "info" | "warning" => {
  if (pr.prState === "MERGED") return "success";
  if (pr.prState === "CLOSED") return "danger";
  if (pr.isDraft) return "neutral";
  if (pr.reviewDecision === "APPROVED") return "success";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "warning";
  return "info";
};

/** UI 2: one check's outcome by `gh`'s bucket (its icon and tone in the list). */
export type CheckOutcome = "pass" | "fail" | "pending" | "skipped";
export const checkOutcome = (bucket: string): CheckOutcome => {
  if (bucket === "pass" || bucket === "success") return "pass";
  if (bucket === "fail" || bucket === "cancel" || bucket === "failure") return "fail";
  if (bucket === "pending") return "pending";
  return "skipped";
};

/**
 * Where a ✨ draft lands, given the box as it is when the draft arrives (not when ✨ was clicked:
 * the model takes seconds and the owner may type meanwhile). Typed text is replaced only on confirm.
 */
export const landDraft = (current: string, drafted: string): { readonly fill: string } | { readonly confirm: string } =>
  current.trim() === "" ? { fill: drafted } : { confirm: drafted };

/** The form's Create: not while busy, read-only (a write block appeared after it opened) or untitled. */
export const canCreatePr = (s: { readonly busy: boolean; readonly readOnly: boolean; readonly title: string }): boolean =>
  !s.busy && !s.readOnly && s.title.trim() !== "";

export const checksText = (s: ChecksSummary): string => {
  if (s.total === 0) return s.unavailable === true ? "Checks unavailable" : "No checks";
  if (s.fail > 0) return `${s.fail} failing`;
  if (s.pending > 0) return `${s.pending} running`;
  return `${s.pass}/${s.total} passed`;
};

// ---------------------------------------------------------------------------------------------
// S7: one graph row's SVG geometry.
// ---------------------------------------------------------------------------------------------

/**
 * The next history page after the rows already shown. Pages read at different times can overlap
 * when history moved in between: a sha already listed is left out (it would collide React keys).
 */
export const appendLogPage = <R extends { readonly sha: string }>(old: ReadonlyArray<R>, page: ReadonlyArray<R>): ReadonlyArray<R> => {
  const seen = new Set(old.map((r) => r.sha));
  const fresh = page.filter((r) => {
    if (seen.has(r.sha)) return false;
    seen.add(r.sha);
    return true;
  });
  return fresh.length === 0 ? old : [...old, ...fresh];
};

export type LogPage<R> = { readonly ok: true; readonly commits: ReadonlyArray<R>; readonly hasMore: boolean } | { readonly ok: false; readonly error: string };
export type LogUpdate<R> = { readonly rows: (old: ReadonlyArray<R>) => ReadonlyArray<R>; readonly hasMore: boolean } | { readonly error: string };

/**
 * The history's paging. Each `reset` (a new target or nonce) starts a generation; an answer from
 * an older one is dropped, so a slow page of the previous target never lands over the new list
 * (and a reset is never skipped because a page is in flight). Within a generation one `more`
 * runs at a time, and only once the first page is in.
 */
export class LogPager<R extends { readonly sha: string }> {
  private generation = 0;
  private paging: number | null = null;
  /** The server offset of the next page; 0 until this generation's first page landed. */
  private next = 0;
  private readonly fetchPage: (skip: number) => Promise<LogPage<R>>;
  private readonly onPage: (u: LogUpdate<R>) => void;
  constructor(fetchPage: (skip: number) => Promise<LogPage<R>>, onPage: (u: LogUpdate<R>) => void) {
    this.fetchPage = fetchPage;
    this.onPage = onPage;
  }

  reset(): Promise<void> {
    this.generation += 1;
    this.paging = null;
    this.next = 0;
    return this.load(true);
  }

  more(): Promise<void> {
    if (this.next === 0 || this.paging === this.generation) return Promise.resolve();
    return this.load(false);
  }

  private async load(first: boolean): Promise<void> {
    const gen = this.generation;
    const skip = first ? 0 : this.next;
    if (!first) this.paging = gen;
    const r = await this.fetchPage(skip);
    if (gen !== this.generation) return;
    if (!first) this.paging = null;
    if (!r.ok) {
      this.onPage({ error: r.error });
      return;
    }
    this.next = skip + r.commits.length;
    this.onPage({ rows: (old) => appendLogPage(first ? [] : old, r.commits), hasMore: r.hasMore });
  }
}

export const LANE_W = 12;
/** UI 2: one history row, on the 4 px grid with room for the author's avatar. */
export const ROW_H = 32;
/** UI v3: the Git page's history row (subject over author and time, GitHub Desktop style). */
export const HISTORY_ROW_H = 48;

const x = (lane: number) => lane * LANE_W + LANE_W / 2;

/** SVG path data per segment (`top`: top edge → middle; `bottom`: middle → bottom edge) of a row `h` tall. */
export const segmentPaths = (
  top: ReadonlyArray<ScmLaneSegment>,
  bottom: ReadonlyArray<ScmLaneSegment>,
  h: number = ROW_H,
): ReadonlyArray<{ readonly d: string; readonly color: number }> => {
  const mid = h / 2;
  const line = (x1: number, y1: number, x2: number, y2: number) =>
    x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;
  return [
    ...top.map((s) => ({ d: line(x(s.from), 0, x(s.to), mid), color: s.color })),
    ...bottom.map((s) => ({ d: line(x(s.from), mid, x(s.to), h), color: s.color })),
  ];
};

export const nodeX = x;

/** `%D` → chips: "HEAD -> main, origin/main, tag: v1" → ["main", "origin/main", "v1"] with HEAD marked. */
export const refChips = (
  refs: string,
  /** The repository's remotes: `origin/x` is remote, a local `team/x` is not. Absent: any `a/b` reads as remote. */
  remotes?: ReadonlyArray<string>,
): ReadonlyArray<{ readonly name: string; readonly head: boolean; readonly tag: boolean; readonly remote: boolean }> =>
  refs
    .split(",")
    .map((r) => r.trim())
    .filter((r) => r !== "" && r !== "HEAD" && !r.endsWith("/HEAD"))
    .map((r) => {
      const head = r.startsWith("HEAD -> ");
      const name = head ? r.slice("HEAD -> ".length) : r.startsWith("tag: ") ? r.slice(5) : r;
      const tag = r.startsWith("tag: ");
      const slash = name.indexOf("/");
      const remote =
        !head && !tag && slash > 0 && (remotes === undefined ? true : remotes.includes(name.slice(0, slash)));
      return { name, head, tag, remote };
    });

/**
 * UI v3 History: the chips a row shows (VSlackGitHistory): local branches and tags, the checked-out
 * branch first; remote-tracking refs only when no local branch of that name is on the row.
 */
export const shownRefChips = (refs: string, remotes?: ReadonlyArray<string>) => {
  const chips = refChips(refs, remotes);
  const local = new Set(chips.filter((c) => !c.remote).map((c) => c.name));
  return chips
    .filter((c) => !c.remote || !local.has(c.name.slice(c.name.indexOf("/") + 1)))
    .toSorted((a, b) => Number(b.head) - Number(a.head));
};

const COAUTHOR = /^co-authored-by:\s*(.+?)\s*(<[^>]*>)?\s*$/i;

/** UI v3 History: a commit message's subject, its body without `Co-authored-by` trailers, and the co-authors' names (pure). */
export const splitMessage = (message: string): { readonly subject: string; readonly body: string; readonly coAuthors: ReadonlyArray<string> } => {
  const [subject = "", ...rest] = message.split("\n");
  const coAuthors: string[] = [];
  const kept = rest.filter((l) => {
    const m = COAUTHOR.exec(l.trim());
    if (m === null) return true;
    if (m[1] !== undefined && !coAuthors.includes(m[1])) coAuthors.push(m[1]);
    return false;
  });
  return { subject, body: kept.join("\n").trim(), coAuthors };
};
