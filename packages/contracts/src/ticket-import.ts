import { Schema } from "effect";
import type { CardPriority, CardType } from "./board.js";

/*
 * Ticket import (2026-12-14): Jira and Linear tickets come onto the board as cards, one way and
 * one shot. Aftermath never writes to a tracker, never syncs in the background and never holds a
 * tracker's token: a ticket reaches the board either from a CSV the owner exported (the board's
 * Import dialog) or from an agent that read it with the owner's own connector (`board_create_card`
 * with `source`, `sourceKey` and `sourceUrl`). Both go through one core on the server; the mapping
 * below is shared, so the dialog's preview shows what the import will make.
 */

export const TRACKER_SOURCES = ["jira", "linear"] as const;
export const TrackerSource = Schema.Literals(TRACKER_SOURCES);
export type TrackerSource = typeof TrackerSource.Type;

/** The most tickets one import takes. */
export const IMPORT_MAX = 200;
/** A ticket key as both trackers write it: a project prefix, a dash, a number ("ATT-123", "ENG-42"). */
export const TICKET_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}-\d{1,9}$/;
const URL_MAX = 2048;

/** One ticket as it was read, the tracker's own words for priority and type. */
export const ImportedTicket = Schema.Struct({
  source: TrackerSource,
  key: Schema.String,
  /** The ticket's page in its tracker; only `https:` (or `http:`) links are kept. */
  url: Schema.optionalKey(Schema.String),
  title: Schema.String,
  /** Plain text or markdown; HTML is stripped. Never rendered as HTML. */
  description: Schema.optionalKey(Schema.String),
  /** Jira: Highest/High/Medium/Low/Lowest. Linear: Urgent/High/Medium/Low/No priority. */
  priority: Schema.optionalKey(Schema.String),
  /** Jira's issue type (Bug, Story, Task, Epic…). */
  type: Schema.optionalKey(Schema.String),
  /** Linear's labels (Bug, Feature…), which say its type. */
  labels: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ImportedTicket = typeof ImportedTicket.Type;

/** Where new cards go: Backlog, or To do when the import asks. Never further. */
export const ImportColumn = Schema.Literals(["backlog", "todo"]);
export type ImportColumn = typeof ImportColumn.Type;

export const ImportSkip = Schema.Struct({ key: Schema.String, reason: Schema.String });
export type ImportSkip = typeof ImportSkip.Type;

/** What one import did, by ticket key. */
export const ImportSummary = Schema.Struct({
  added: Schema.Array(Schema.String),
  updated: Schema.Array(Schema.String),
  skipped: Schema.Array(ImportSkip),
});
export type ImportSummary = typeof ImportSummary.Type;

export const IMPORT_SKIP = {
  inProgress: "already on the board",
  badKey: "not a ticket key",
  noTitle: "no title",
  duplicate: "twice in this import",
  overCap: `over ${IMPORT_MAX} tickets`,
} as const;

/** "12 added, 3 updated, 2 skipped: ATT-1 (already on the board), …" */
export const importSummaryText = (s: ImportSummary): string => {
  const head = `${s.added.length} added, ${s.updated.length} updated, ${s.skipped.length} skipped`;
  if (s.skipped.length === 0) return head;
  return `${head}: ${s.skipped.map((k) => `${k.key} (${k.reason})`).join(", ")}`;
};

const norm = (s: string | undefined): string => (s ?? "").trim().toLowerCase();

/**
 * The tracker's priority as the board's. The top level maps to High: Urgent is the owner's only.
 * Unknown or empty: undefined (the board's default).
 */
export const mapTicketPriority = (source: TrackerSource, raw: string | undefined): CardPriority | undefined => {
  const p = norm(raw).replace(/^\d+\s*[-:.]?\s*/, "");
  if (p === "") return undefined;
  if (source === "jira") {
    if (p === "highest" || p === "blocker" || p === "critical" || p === "high") return "high";
    if (p === "medium") return "medium";
    if (p === "low") return "low";
    if (p === "lowest" || p === "trivial") return "none";
    return undefined;
  }
  if (p === "urgent" || p === "high") return "high";
  if (p === "medium") return "medium";
  if (p === "low") return "low";
  if (p === "no priority" || p === "none") return "none";
  return undefined;
};

const JIRA_TYPES: Readonly<Record<string, CardType>> = {
  bug: "bug",
  defect: "bug",
  story: "feature",
  "new feature": "feature",
  feature: "feature",
  epic: "feature",
  improvement: "feature",
  task: "chore",
  "sub-task": "chore",
  subtask: "chore",
  chore: "chore",
};

/** Jira's issue type, or Linear's labels, as the board's type. Unknown: undefined (not set). */
export const mapTicketType = (
  source: TrackerSource,
  raw: string | undefined,
  labels: readonly string[] = [],
): CardType | undefined => {
  if (source === "jira") return JIRA_TYPES[norm(raw)];
  const set = new Set(labels.map(norm));
  if (raw !== undefined) set.add(norm(raw));
  if (set.has("bug")) return "bug";
  if (set.has("feature") || set.has("improvement")) return "feature";
  if (set.has("chore")) return "chore";
  return undefined;
};

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

/**
 * A ticket's description as plain text: tags gone (a `<br>`, `</p>` or `</li>` becomes a line
 * break), the common entities decoded, line endings normalised, trimmed. Untrusted: the board
 * shows it as text only.
 */
export const ticketPlainText = (raw: string | undefined): string => {
  if (raw === undefined) return "";
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<\s*(script|style)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, "")
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|h[1-6]|tr)\s*>/gi, "\n")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, e: string) => ENTITIES[e] ?? "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
};

/** The link kept for a ticket: an `http(s):` URL, else none. */
export const ticketUrl = (raw: string | undefined): string | undefined => {
  const u = (raw ?? "").trim();
  if (u === "" || u.length > URL_MAX) return undefined;
  try {
    const parsed = new URL(u);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
};

/** A key as written ("att-123 " → "ATT-123"), or null when it is none. */
export const ticketKey = (raw: string): string | null => {
  const k = raw.trim().toUpperCase();
  return TICKET_KEY_RE.test(k) ? k : null;
};
