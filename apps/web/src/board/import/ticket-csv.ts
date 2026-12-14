import {
  type CardPriority,
  type CardType,
  type ImportedTicket,
  mapTicketPriority,
  mapTicketType,
  ticketKey,
  type TrackerSource,
} from "@aftermath/contracts";

/*
 * Ticket import (2026-12-14), the board's Import dialog: a CSV the owner exported from Jira
 * (Issues → Export → CSV) or Linear (Export → CSV), read here, in the app. No credentials: the
 * file is all there is. The tracker is told from the header row; each row becomes an
 * `ImportedTicket` (the server maps and stores it), with the board's priority and type for the
 * preview. Descriptions are untrusted text: the server strips HTML and the board shows text only.
 */

/** The largest file the dialog reads. */
export const CSV_MAX_BYTES = 10 * 1024 * 1024;

/**
 * RFC 4180 rows: comma-separated, a field in double quotes may hold commas, line breaks and `""`
 * (one quote). CRLF or LF; a leading BOM is dropped; a trailing empty line is no row.
 */
export const parseCsv = (text: string): string[][] => {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
};

const norm = (h: string): string => h.trim().toLowerCase();

/** The tracker a header row comes from, or null when it is neither export. */
export const detectTracker = (header: readonly string[]): TrackerSource | null => {
  const h = new Set(header.map(norm));
  if (h.has("issue key") && h.has("summary")) return "jira";
  if (h.has("id") && h.has("title") && (h.has("team") || h.has("status"))) return "linear";
  return null;
};

/** A row of the preview: the ticket to send, and what the board will make of it. */
export interface TicketRow {
  readonly ticket: ImportedTicket;
  /** The key as the board writes it (null: none, the row cannot be imported). */
  readonly key: string | null;
  readonly title: string;
  readonly typeLabel: string;
  readonly priorityLabel: string;
  readonly priority: CardPriority | undefined;
  readonly type: CardType | undefined;
}

export type ParsedTickets =
  | { readonly ok: true; readonly source: TrackerSource; readonly rows: readonly TicketRow[] }
  | { readonly ok: false; readonly error: string };

export const CSV_COPY = {
  empty: "The file has no rows.",
  unknown: "This isn't a Jira or Linear CSV export: its first row has no Issue key and Summary (Jira) or ID and Title (Linear) columns.",
  tooLarge: "The file is larger than 10 MB.",
} as const;

/** Every column named `name` (Jira repeats some, as "Labels" once per label). */
const columnsOf = (header: readonly string[], ...names: string[]): number[] => {
  const wanted = new Set(names.map(norm));
  return header.flatMap((h, i) => (wanted.has(norm(h)) ? [i] : []));
};

const first = (row: readonly string[], cols: readonly number[]): string => {
  for (const c of cols) {
    const v = (row[c] ?? "").trim();
    if (v !== "") return v;
  }
  return "";
};

const all = (row: readonly string[], cols: readonly number[]): string[] =>
  cols.flatMap((c) => (row[c] ?? "").split(",").map((v) => v.trim())).filter((v) => v !== "");

/** Reads an export: the tracker from its header, a ticket per row. */
export const parseTicketCsv = (text: string): ParsedTickets => {
  const rows = parseCsv(text);
  const header = rows[0];
  if (header === undefined || rows.length < 2) return { ok: false, error: CSV_COPY.empty };
  const source = detectTracker(header);
  if (source === null) return { ok: false, error: CSV_COPY.unknown };
  const col =
    source === "jira"
      ? {
          key: columnsOf(header, "Issue key"),
          title: columnsOf(header, "Summary"),
          description: columnsOf(header, "Description"),
          priority: columnsOf(header, "Priority"),
          type: columnsOf(header, "Issue Type"),
          labels: [] as number[],
          url: columnsOf(header, "URL", "Link", "Issue URL"),
        }
      : {
          key: columnsOf(header, "ID"),
          title: columnsOf(header, "Title"),
          description: columnsOf(header, "Description"),
          priority: columnsOf(header, "Priority"),
          type: [] as number[],
          labels: columnsOf(header, "Labels"),
          url: columnsOf(header, "URL", "Link", "Issue URL"),
        };
  const out = rows.slice(1).map((row): TicketRow => {
    const rawKey = first(row, col.key);
    const title = first(row, col.title);
    const description = first(row, col.description);
    const priorityRaw = first(row, col.priority);
    const typeRaw = first(row, col.type);
    const labels = all(row, col.labels);
    const url = first(row, col.url);
    const ticket: ImportedTicket = {
      source,
      key: rawKey,
      title,
      ...(description === "" ? {} : { description }),
      ...(priorityRaw === "" ? {} : { priority: priorityRaw }),
      ...(typeRaw === "" ? {} : { type: typeRaw }),
      ...(labels.length === 0 ? {} : { labels }),
      ...(url === "" ? {} : { url }),
    };
    const type = mapTicketType(source, typeRaw === "" ? undefined : typeRaw, labels);
    return {
      ticket,
      key: ticketKey(rawKey),
      title,
      typeLabel: source === "jira" ? typeRaw : labels.join(", "),
      priorityLabel: priorityRaw,
      priority: mapTicketPriority(source, priorityRaw),
      type,
    };
  });
  return { ok: true, source, rows: out };
};
