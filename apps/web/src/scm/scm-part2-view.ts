import {
  type LineSelection,
  type ParsedPatch,
  type RenderedSide,
  type ScmConflictState,
  type ScmLaneSegment,
  type ScmOperation,
  selectionBetween,
} from "@aftermath/contracts";

/*
 * Git panel part 2 (pure): the panel's selection mapping, conflict regions, commit draft and graph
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

/** One side of a conflict, both (git's "ours" first), or the owner's own lines. */
export type ConflictChoice = "ours" | "theirs" | "both" | { readonly text: string };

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
    else if (choice !== null) lines.push(...(choice.text === "" ? [] : choice.text.split("\n")));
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

const MERGE_WORDS: Readonly<Record<ScmOperation, { readonly doing: string; readonly name: string }>> = {
  merge: { doing: "Merging", name: "merge" },
  rebase: { doing: "Rebasing onto", name: "rebase" },
  "cherry-pick": { doing: "Cherry-picking", name: "cherry-pick" },
  revert: { doing: "Reverting", name: "revert" },
};

/** The merge screen's words: what is coming in, and its two last buttons. No operation: clashes with nothing to finish. */
export const mergeWords = (state: Pick<ScmConflictState, "operation" | "theirs" | "otherLabel" | "otherSha">) => {
  if (state.operation === null) return { title: "Conflicts", finish: null, cancel: null, cancelTitle: "" };
  const w = MERGE_WORDS[state.operation];
  const what = state.theirs ?? state.otherLabel ?? state.otherSha?.slice(0, 7) ?? "";
  return { title: `${w.doing} ${what}`.trim(), finish: `Finish ${w.name}`, cancel: `Cancel ${w.name}`, cancelTitle: `Cancel the ${w.name}?` };
};

/** "2 of 3 files need you" (every file is done once none is left). */
export const mergeLeftText = (left: number, total: number): string =>
  left === 0 ? (total === 1 ? "The file is done" : `All ${total} files are done`) : `${left} of ${total} ${total === 1 ? "file needs" : "files need"} you`;

/**
 * Which of git's sides is the owner's. In a rebase git's "ours" is the branch the commits go on
 * top of and "theirs" is the owner's own commit, so the screen swaps them back.
 */
export const conflictSides = (state: Pick<ScmConflictState, "operation" | "theirs" | "branch"> | null) => {
  const mine = { name: "Yours", from: state?.branch ?? "" };
  const other = { name: "Theirs", from: state?.theirs ?? "" };
  return state?.operation === "rebase"
    ? [{ side: "theirs" as const, ...mine }, { side: "ours" as const, ...other }]
    : [{ side: "ours" as const, ...mine }, { side: "theirs" as const, ...other }];
};

/** A file with conflicts as the merge screen draws it: numbered lines, and each conflict with both sides from the same line. */
export type ConflictBlock =
  | { readonly kind: "text"; readonly from: number; readonly lines: ReadonlyArray<string> }
  | { readonly kind: "conflict"; readonly index: number; readonly from: number; readonly ours: ReadonlyArray<string>; readonly theirs: ReadonlyArray<string> };

/** Numbers a parsed file's lines as it will read once its choices are saved (an open conflict counts its longer side). */
export const conflictBlocks = (segments: ReadonlyArray<Segment>, choices: ReadonlyArray<ConflictChoice | null>): ReadonlyArray<ConflictBlock> => {
  let from = 1;
  let index = 0;
  return segments.map((s): ConflictBlock => {
    const at = from;
    if (s.kind === "text") {
      from += s.lines.length;
      return { kind: "text", from: at, lines: s.lines };
    }
    const choice = choices[index] ?? null;
    const size =
      choice === null
        ? Math.max(s.ours.length, s.theirs.length)
        : choice === "both"
          ? s.ours.length + s.theirs.length
          : typeof choice === "string"
            ? s[choice].length
            : choice.text === ""
              ? 0
              : choice.text.split("\n").length;
    from += size;
    return { kind: "conflict", index: index++, from: at, ours: s.ours, theirs: s.theirs };
  });
};

/** What "Let Claude resolve the rest" asks: the open files only, and nothing past them (the owner finishes the merge). */
export const conflictPrompt = (state: ScmConflictState): string => {
  const words = mergeWords(state);
  const what = state.operation === null ? "Some files here have conflicts." : `A ${MERGE_WORDS[state.operation].name} stopped on conflicts here${state.theirs === undefined ? "" : ` (${state.theirs} into ${state.branch ?? "this branch"})`}.`;
  return [
    `${what} Resolve the conflicts in these files:`,
    "",
    ...state.files.map((f) => `- ${f.path}`),
    "",
    "Keep what both sides meant to do, and remove every conflict marker. Edit only these files. Don't stage, commit, or push anything, and don't abort: I check the result and " +
      (words.finish === null ? "commit it myself." : "finish it myself on the Git page."),
  ].join("\n");
};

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
// S6: the commit box's ✨ draft.
// ---------------------------------------------------------------------------------------------

/**
 * Where a ✨ draft lands, given the box as it is when the draft arrives (not when ✨ was clicked:
 * the model takes seconds and the owner may type meanwhile). Typed text is replaced only on confirm.
 */
export const landDraft = (current: string, drafted: string): { readonly fill: string } | { readonly confirm: string } =>
  current.trim() === "" ? { fill: drafted } : { confirm: drafted };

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
export const HISTORY_ROW_H = 52;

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
