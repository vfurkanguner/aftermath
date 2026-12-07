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

/** The card the "Ask an agent" button opens. */
export const conflictCardText = (state: {
  readonly operation: string | null;
  readonly otherSha: string | null;
  readonly otherLabel: string | null;
  readonly branch: string | null;
  readonly files: ReadonlyArray<{ readonly path: string }>;
}): { readonly title: string; readonly description: string } => {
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
      `The project checkout stopped on a ${state.operation ?? "merge"} conflict: ${other} into ${into}.`,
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

export type ChecksSummary = { readonly pass: number; readonly fail: number; readonly pending: number; readonly total: number };

export const checksSummary = (pr: Extract<ScmPr, { state: "pr" }>): ChecksSummary => {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  for (const c of pr.checks) {
    if (c.bucket === "pass" || c.bucket === "success") pass += 1;
    else if (c.bucket === "fail" || c.bucket === "cancel" || c.bucket === "failure") fail += 1;
    else if (c.bucket === "pending") pending += 1;
  }
  return { pass, fail, pending, total: pr.checks.length };
};

export const prStateText = (pr: Extract<ScmPr, { state: "pr" }>): string => {
  if (pr.prState === "MERGED") return "Merged";
  if (pr.prState === "CLOSED") return "Closed";
  if (pr.isDraft) return "Draft";
  if (pr.reviewDecision === "APPROVED") return "Approved";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "Changes requested";
  return "Open";
};

export const checksText = (s: ChecksSummary): string => {
  if (s.total === 0) return "No checks";
  if (s.fail > 0) return `${s.fail} failing`;
  if (s.pending > 0) return `${s.pending} running`;
  return `${s.pass}/${s.total} passed`;
};

// ---------------------------------------------------------------------------------------------
// S7: one graph row's SVG geometry.
// ---------------------------------------------------------------------------------------------

export const LANE_W = 12;
export const ROW_H = 26;

const x = (lane: number) => lane * LANE_W + LANE_W / 2;

/** SVG path data per segment (`top`: top edge → middle; `bottom`: middle → bottom edge). */
export const segmentPaths = (
  top: ReadonlyArray<ScmLaneSegment>,
  bottom: ReadonlyArray<ScmLaneSegment>,
): ReadonlyArray<{ readonly d: string; readonly color: number }> => {
  const mid = ROW_H / 2;
  const line = (x1: number, y1: number, x2: number, y2: number) =>
    x1 === x2 ? `M${x1} ${y1}V${y2}` : `M${x1} ${y1}C${x1} ${(y1 + y2) / 2} ${x2} ${(y1 + y2) / 2} ${x2} ${y2}`;
  return [
    ...top.map((s) => ({ d: line(x(s.from), 0, x(s.to), mid), color: s.color })),
    ...bottom.map((s) => ({ d: line(x(s.from), mid, x(s.to), ROW_H), color: s.color })),
  ];
};

export const nodeX = x;

/** `%D` → chips: "HEAD -> main, origin/main, tag: v1" → ["main", "origin/main", "v1"] with HEAD marked. */
export const refChips = (refs: string): ReadonlyArray<{ readonly name: string; readonly head: boolean; readonly tag: boolean; readonly remote: boolean }> =>
  refs
    .split(",")
    .map((r) => r.trim())
    .filter((r) => r !== "" && r !== "HEAD" && !r.endsWith("/HEAD"))
    .map((r) => {
      const head = r.startsWith("HEAD -> ");
      const name = head ? r.slice("HEAD -> ".length) : r.startsWith("tag: ") ? r.slice(5) : r;
      return { name, head, tag: r.startsWith("tag: "), remote: !head && name.includes("/") && !r.startsWith("tag: ") };
    });
