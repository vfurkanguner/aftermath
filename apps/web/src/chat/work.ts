import type { PartView } from "@/data/thread-view";
import { isConsultTool } from "./consult";
import type { PartSegment } from "./segments";
import { type DiffCount, plainStep, sumDiffs } from "./step-line";
import { batchKind, batchText, checksOf, isCheckCommand, mcpServer, stepTime, stringField, type ToolPart } from "./steps";

/*
 * A turn's work as its box draws it: one row for each kind of work, however often the agent went
 * back to it, in the order each first came. What runs now has a row of its own, the last.
 */

export type CallKind = "read" | "edit" | "search" | "command" | "checks" | "web" | "mcp" | "other";

export interface CallRow {
  readonly kind: "calls";
  readonly key: string;
  readonly calls: CallKind;
  readonly parts: readonly ToolPart[];
  /** They run now; else each has its result, or was cut off with its turn. */
  readonly live: boolean;
}
export type WorkRow =
  | CallRow
  /** What the agent thought, and what it said between two steps. */
  | { readonly kind: "thoughts" | "said"; readonly key: string; readonly segments: readonly PartSegment[] }
  /** Drawn by itself: an answered request, a question to another agent. */
  | { readonly kind: "own"; readonly key: string; readonly segments: readonly PartSegment[] };

const groupOf = (part: ToolPart): readonly [kind: CallKind, group: string] => {
  if (part.name === "Bash") return isCheckCommand(stringField(part, "command") ?? "") ? ["checks", "checks"] : ["command", "command"];
  if (part.name === "Write") return ["edit", "edit"];
  if (part.name === "WebSearch" || part.name === "WebFetch") return ["web", "web"];
  const kind = batchKind(part);
  if (kind !== null) return [kind, kind];
  const server = mcpServer(part);
  return server === null ? ["other", part.toolCallId] : ["mcp", `mcp:${server}`];
};

/** `running`: the turn still runs, so a call without a result is at work. */
export const workRows = (segments: readonly PartSegment[], running: boolean): readonly WorkRow[] => {
  const rows = new Map<string, WorkRow>();
  const live = new Map<string, WorkRow>();
  const add = (kind: "thoughts" | "said" | "own", key: string, s: PartSegment): void => {
    const row = rows.get(key);
    rows.set(key, { kind, key, segments: [...(row === undefined || row.kind === "calls" ? [] : row.segments), s] });
  };
  for (const s of segments) {
    // A helper has a card of its own.
    if (s.kind === "subagent") continue;
    const parts: readonly PartView[] = s.kind === "batch" ? s.parts : [s.part];
    for (const part of parts) {
      if (part.kind === "reasoning") {
        if (part.text.trim() !== "") add("thoughts", "thoughts", s);
      } else if (part.kind === "text") {
        if (part.text.trim() !== "") add("said", "said", s);
      } else if (part.kind !== "tool") add("own", `own:${s.index}`, s);
      else if (isConsultTool(part.name)) add("own", "consults", s);
      else {
        const [calls, group] = groupOf(part);
        const now = running && part.output === null;
        const [to, key] = now ? [live, `live:${group}`] : [rows, group];
        const row = to.get(key);
        to.set(key, { kind: "calls", key, calls, live: now, parts: [...(row?.kind === "calls" ? row.parts : []), part] });
      }
    }
  }
  return [...rows.values(), ...live.values()];
};

export interface RowWords {
  readonly label: string;
  /** At the far end: the lines an edit changed, else words. */
  readonly diff?: DiffCount | undefined;
  readonly end?: string | undefined;
  /** The end says that the checks did not pass. */
  readonly bad?: boolean;
}

const plural = (n: number, one: string, many: string): string => `${n} ${n === 1 ? one : many}`;

/** "Searched the web, read 6 pages". */
const webWords = (parts: readonly ToolPart[], live: boolean): string => {
  const pages = new Set(parts.flatMap((p) => (p.name === "WebFetch" ? [stringField(p, "url") ?? p.toolCallId] : []))).size;
  const read = `${live ? "reading" : "read"} ${plural(pages, "page", "pages")}`;
  if (!parts.some((p) => p.name === "WebSearch")) return read.charAt(0).toUpperCase() + read.slice(1);
  const searched = live ? "Searching the web" : "Searched the web";
  return pages === 0 ? searched : `${searched}, ${read}`;
};

const labelOf = ({ calls, parts, live }: CallRow): string => {
  const last = parts.at(-1)!;
  if (calls === "checks") return plainStep(last, live ? "running" : "done");
  if (parts.length === 1) return plainStep(last);
  if (calls === "web") return webWords(parts, live);
  if (calls === "mcp") return `${live ? "Using" : "Used"} ${mcpServer(last)} ${parts.length} times`;
  return calls === "other" ? plainStep(last) : batchText(calls, parts);
};

/** A row's words. `over`: the turn ended, so how long it took is worth a look. */
export const rowWords = (row: CallRow, over: boolean): RowWords => {
  const label = labelOf(row);
  if (row.live) return { label };
  if (row.parts.some((p) => p.output === null)) return { label, end: "Stopped" };
  if (row.calls === "checks") {
    // The newest run counts: what failed before it was fixed.
    const last = checksOf([row.parts.at(-1)!]);
    if (last !== null && !last.ok) return { label, end: last.failed === null ? "Did not pass" : `${last.failed} did not pass`, bad: true };
    if (last !== null && last.passed !== null) return { label, end: `${last.passed} passed` };
  }
  const diff = row.calls === "edit" ? sumDiffs(row.parts) : undefined;
  if (diff !== undefined) return { label, diff };
  const failed = row.parts.filter((p) => p.isError).length;
  // "Could not read cart.ts" says it already.
  if (failed > 0 && (row.parts.length > 1 || row.calls === "command")) return { label, end: row.parts.length === 1 ? "Did not work" : `${failed} did not work` };
  return { label, end: over ? (stepTime(row.parts) ?? undefined) : undefined };
};
