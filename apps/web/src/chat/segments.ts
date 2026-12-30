import { artifactOfToolCall, BOT_TOOLS, botTool, COMMENT_ANSWER_TOOL, COMMENTS_SERVER_NAME, isHtmlPath, PLAN_TOOL, QUESTION_TOOL } from "@aftermath/contracts";
import type { PartView } from "@/data/thread-view";
import { isConsultPart } from "./consult";
import { type BatchKind, batchKind, type ToolPart } from "./steps";

/*
 * A turn's parts as drawn. `segmentParts` nests and batches them; `splitTurn` tells a finished
 * turn's work (behind its fold) from what it leaves on show: the answer, notices, app views, pages
 * it wrote, and the owner's own answers.
 */

/** The tools that start a subagent: Claude Code's `Agent` (formerly `Task`). */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["Agent", "Task"]);

/** A tool call that started a subagent, whose steps are grouped under it. */
export const isSubagentPart = (part: PartView): part is ToolPart => part.kind === "tool" && SUBAGENT_TOOLS.has(part.name);

/** The subagent a part belongs to (its starting tool call's id), if any. */
const parentOf = (part: PartView): string | undefined =>
  part.kind === "text" || part.kind === "reasoning" || part.kind === "tool" ? part.parent : undefined;

export type PartSegment =
  | { kind: "part"; part: PartView; index: number }
  | { kind: "batch"; batch: BatchKind; parts: ToolPart[]; index: number }
  | { kind: "subagent"; part: ToolPart; index: number; children: PartSegment[]; steps: number };

/**
 * The turn's parts one level at a time: a subagent's own parts (`parent` set) go under the tool
 * call that started it, recursively; a part whose subagent call is not in the turn stays at the
 * top. On each level every run of two or more calls of one kind folds into one step. `index` is the
 * part's place in the whole turn (the streaming part is the turn's last). `without` is left out:
 * the call the live line speaks for (`liveCall`).
 */
/** An answer to a comment on a changed line is read under that line: it is no step. One that failed stays. */
const isShownComment = (part: ToolPart): boolean => part.name === `mcp__${COMMENTS_SERVER_NAME}__${COMMENT_ANSWER_TOOL}` && !part.isError;

/** A bot's list has its card, and its last word is for the sidebar: neither is a step. */
const isBotShown = (part: ToolPart): boolean => !part.isError && (part.name === botTool(BOT_TOOLS.show) || part.name === botTool(BOT_TOOLS.done));

export const segmentParts = (parts: readonly PartView[], without: PartView | null = null): PartSegment[] => {
  // A part nests only under a subagent call that comes before it in the turn: anything else (an
  // unknown parent, a call of another name, a loop) stays at the top, so no step is ever hidden.
  const subagentCalls = new Set<string>();
  const byParent = new Map<string | undefined, number[]>();
  // A question or a plan has its own card: its call is not a step as well.
  const asked = new Set(parts.flatMap((p) => (p.kind === "approval" && (p.toolName === QUESTION_TOOL || p.toolName === PLAN_TOOL) ? [p.toolName] : [])));
  parts.forEach((part, index) => {
    if (part === without || (part.kind === "tool" && (asked.has(part.name) || isShownComment(part) || isBotShown(part)))) return;
    const parent = parentOf(part);
    const key = parent !== undefined && subagentCalls.has(parent) ? parent : undefined;
    if (isSubagentPart(part)) subagentCalls.add(part.toolCallId);
    const list = byParent.get(key);
    if (list === undefined) byParent.set(key, [index]);
    else list.push(index);
  });
  const level = (parent: string | undefined, seen: ReadonlySet<string>): PartSegment[] => {
    const indices = byParent.get(parent) ?? [];
    const out: PartSegment[] = [];
    let k = 0;
    while (k < indices.length) {
      const i = indices[k]!;
      const part = parts[i]!;
      const batch = batchKind(part);
      if (batch !== null) {
        let j = k;
        while (j < indices.length && batchKind(parts[indices[j]!]!) === batch) j += 1;
        if (j - k >= 2) {
          out.push({ kind: "batch", batch, parts: indices.slice(k, j).map((n) => parts[n] as ToolPart), index: i });
          k = j;
          continue;
        }
      }
      // A call never nests inside itself (a malformed parent loop is drawn flat).
      if (isSubagentPart(part) && !seen.has(part.toolCallId)) {
        const children = level(part.toolCallId, new Set([...seen, part.toolCallId]));
        const steps = (byParent.get(part.toolCallId) ?? []).filter((c) => parts[c]!.kind === "tool").length;
        out.push({ kind: "subagent", part, index: i, children, steps });
      } else {
        out.push({ kind: "part", part, index: i });
      }
      k += 1;
    }
    return out;
  };
  return level(undefined, new Set());
};

/**
 * The running call a live line speaks for: the last part of the turn (or of the helper `parent`),
 * when that is a plain call. Drawing its row too would say the same thing twice. Others still
 * running keep their rows, and so does a question to another agent: its row shows the two talking.
 * An answered request comes after the call it was for.
 */
export const liveCall = (parts: readonly PartView[], parent?: string): ToolPart | null => {
  const last = parts.findLast((p) => p.kind !== "approval" || p.decision === null);
  return last?.kind === "tool" && last.output === null && last.app === undefined && last.parent === parent && !isSubagentPart(last) && !isConsultPart(last) ? last : null;
};

export type SegmentRole = "text" | "work" | "shown" | "threads";

/** Where a segment belongs: the agent's words, its work, the threads it handed work to, or something that stays on show. */
export const roleOf = (s: PartSegment): SegmentRole => {
  if (s.kind === "subagent") return "threads";
  if (s.kind !== "part") return "work";
  const part = s.part;
  switch (part.kind) {
    case "text":
      return "text";
    case "notice":
      return "shown";
    case "reasoning":
      return "work";
    case "tool":
      return part.app === undefined ? "work" : "shown";
    case "approval":
      return part.toolName === QUESTION_TOOL || part.toolName === PLAN_TOOL ? "shown" : "work";
  }
};

const isWords = (s: PartSegment): boolean => s.kind === "part" && s.part.kind === "text" && s.part.text.trim() !== "";

/** Tools whose `file_path` names a file they wrote. */
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);

/** The HTML file a finished, successful write tool call wrote; `null` for any other call. */
export const writtenHtmlPath = (part: { name: string; input: unknown; output: string | null; isError: boolean }): string | null => {
  if (!WRITE_TOOLS.has(part.name) || part.output === null || part.isError) return null;
  if (typeof part.input !== "object" || part.input === null) return null;
  const path = (part.input as Record<string, unknown>)["file_path"];
  return typeof path === "string" && isHtmlPath(path) ? path : null;
};

export interface SplitTurn {
  /** Behind the fold, in order: the steps and what the agent said between them. */
  readonly work: readonly PartSegment[];
  /** Always on show, in order. A written page's Render sits here without its row. */
  readonly shown: readonly PartSegment[];
  /** The subagents it started, in order: a card of their own. */
  readonly threads: readonly Extract<PartSegment, { kind: "subagent" }>[];
  /** The agent's last words are among `shown`. */
  readonly answered: boolean;
  /** Pages (`.html`) written behind the fold: their Render stays on show. */
  readonly pages: readonly ToolPart[];
  /** Artifacts published behind the fold, each by its newest call: their card stays on show. */
  readonly artifacts: readonly ToolPart[];
}

/** A finished turn: the agent's last run of words is its answer; the work before it folds away. */
export const splitTurn = (segments: readonly PartSegment[]): SplitTurn => {
  const last = segments.findLastIndex(isWords);
  let first = last;
  while (first > 0 && roleOf(segments[first - 1]!) !== "work" && roleOf(segments[first - 1]!) !== "threads") first -= 1;
  const work: PartSegment[] = [];
  const shown: PartSegment[] = [];
  const threads: Extract<PartSegment, { kind: "subagent" }>[] = [];
  segments.forEach((s, i) => {
    const role = roleOf(s);
    if (s.kind === "subagent") threads.push(s);
    else if (role === "shown" || (role === "text" && i >= first && i <= last)) shown.push(s);
    else work.push(s);
  });
  const calls = work.flatMap((s) => (s.kind === "batch" ? s.parts : s.kind === "part" && s.part.kind === "tool" ? [s.part] : []));
  const published = new Map<string, ToolPart>();
  for (const p of calls) {
    const artifact = artifactOfToolCall(p.name, p.output, p.isError);
    if (artifact !== null) published.set(artifact.id, p);
  }
  return { work, threads, shown, answered: last !== -1, pages: calls.filter((p) => writtenHtmlPath(p) !== null), artifacts: [...published.values()] };
};
