import { IMPORT_MAX, type ImportColumn, type ImportSummary, importSummaryText, TRACKER_SOURCES, type TrackerSource } from "@aftermath/contracts";
import { type DragEvent, useCallback, useState } from "react";
import { BOARD_SOURCE_NAME } from "@/components/source-logos";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, dialogAction, DialogContent, DialogFooter, DialogHeader, dialogPanel, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { importTickets } from "@/data/board";
import { cn } from "@/lib/utils";
import { closeTicketImport, useTicketImport } from "../board-ui-store";
import { CSV_COPY, CSV_MAX_BYTES, type ParsedTickets, parseTicketCsv } from "./ticket-csv";

/*
 * Ticket import (2026-12-14): the board's Import dialog. Drop (or choose) a CSV exported from Jira
 * or Linear; the tracker is told from its header row, the rows are previewed (key, title, type,
 * priority) with a checkbox each, and the checked ones are imported into Backlog or To do. The
 * file is read here once: nothing connects to Jira or Linear, no token is asked for or kept.
 *
 * The board's Import button asks first which tracker: the dialog then shows where that one's export
 * is. The file itself says which tracker it is from, so either is taken. The other way in is an
 * agent: asked in a thread, it reads tickets with the owner's own Atlassian or Linear connector and
 * puts them on the board (`board_create_card` with `source`).
 */

/** Where each tracker's CSV export is. */
export const EXPORT_PATH: Readonly<Record<TrackerSource, string>> = {
  jira: "Issues › Export › CSV",
  linear: "Settings › Import / Export › Export CSV",
};

export const IMPORT_COPY = {
  title: (source: TrackerSource | null) => (source === null ? "Import tickets" : `Import from ${BOARD_SOURCE_NAME[source]}`),
  found: (file: string, n: number) => `${file}, ${n} ticket${n === 1 ? "" : "s"}`,
  drop: "Drop your CSV here",
  or: "or",
  choose: "choose a file",
  where: "Where to find the file",
  into: "Add them to",
  import: (n: number) => `Import ${n} ticket${n === 1 ? "" : "s"}`,
  cancel: "Cancel",
  done: "Done",
  again: "Import another file",
  max: `At most ${IMPORT_MAX} tickets per import.`,
  noKey: "No ticket key",
} as const;

/** A preview cell the export left empty. */
const NONE = "—";

const COLUMNS: ReadonlyArray<{ readonly value: ImportColumn; readonly label: string }> = [
  { value: "backlog", label: "Backlog" },
  { value: "todo", label: "To do" },
];

/** The rows checked at first: every one with a key, up to the cap. */
const initialChecks = (parsed: ParsedTickets): Set<number> =>
  parsed.ok ? new Set(parsed.rows.flatMap((r, i) => (r.key === null ? [] : [i])).slice(0, IMPORT_MAX)) : new Set();

export function TicketImportDialog({ projectId }: { projectId: string }) {
  const { open, tracker } = useTicketImport(projectId);
  const [parsed, setParsed] = useState<ParsedTickets | null>(null);
  const [fileName, setFileName] = useState("");
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const [column, setColumn] = useState<ImportColumn>("backlog");
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [over, setOver] = useState(false);

  const reset = useCallback(() => {
    setParsed(null);
    setFileName("");
    setChecked(new Set());
    setSummary(null);
    setBusy(false);
  }, []);
  const close = useCallback(() => {
    closeTicketImport(projectId);
    reset();
  }, [projectId, reset]);

  const read = useCallback(
    (file: File | undefined) => {
      if (file === undefined) return;
      setFileName(file.name);
      setSummary(null);
      if (file.size > CSV_MAX_BYTES) {
        setParsed({ ok: false, error: CSV_COPY.tooLarge });
        return;
      }
      void file.text().then((text) => {
        const next = parseTicketCsv(text);
        setParsed(next);
        setChecked(initialChecks(next));
      });
    },
    [],
  );

  const onDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setOver(false);
    read(e.dataTransfer.files[0]);
  };

  const rows = parsed?.ok ? parsed.rows : [];
  const chosen = rows.filter((_, i) => checked.has(i));
  const onImport = () => {
    if (chosen.length === 0 || busy) return;
    setBusy(true);
    void importTickets(
      projectId,
      chosen.map((r) => r.ticket),
      column,
    ).then((s) => {
      setBusy(false);
      if (s !== null) setSummary(s);
    });
  };
  const toggle = (i: number, on: boolean) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (on && next.size < IMPORT_MAX) next.add(i);
      else next.delete(i);
      return next;
    });

  const shownSource = parsed?.ok ? parsed.source : null;
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent
        data-testid="ticket-import"
        data-tracker={tracker ?? undefined}
        showCloseButton={false}
        aria-describedby={undefined}
        className={cn(dialogPanel, parsed?.ok && summary === null ? "max-w-150 sm:max-w-150" : "max-w-115 sm:max-w-115")}
      >
        <DialogHeader className="gap-1.25 text-left">
          <DialogTitle className="text-ui-title font-semibold">{IMPORT_COPY.title(shownSource)}</DialogTitle>
          {parsed?.ok && summary === null ? (
            <p data-testid="ticket-import-format" data-source={parsed.source} className="text-ui-row text-text-muted">
              {IMPORT_COPY.found(fileName, rows.length)}
              {rows.length > IMPORT_MAX ? ` · ${IMPORT_COPY.max}` : null}
            </p>
          ) : null}
        </DialogHeader>

        {summary !== null ? (
          <p data-testid="ticket-import-summary" role="status" className="mt-4 text-ui-row text-text">
            {importSummaryText(summary)}
          </p>
        ) : parsed?.ok ? (
          <>
            <ul data-testid="ticket-import-preview" aria-label="Tickets" className="mt-4 max-h-80 overflow-y-auto rounded-xl border border-sidebar-line bg-surface">
              {rows.map((r, i) => (
                <li key={`${i}-${r.ticket.key}`} data-testid="ticket-import-row" data-key={r.key ?? ""} className="border-t border-sidebar-line first:border-t-0">
                  <label className={cn("flex h-9.5 items-center gap-3 px-3.5 text-ui-base", checked.has(i) ? "text-text" : "text-text-muted")}>
                    <Checkbox
                      data-testid="ticket-import-check"
                      aria-label={`Import ${r.key ?? r.title}`}
                      checked={checked.has(i)}
                      disabled={r.key === null}
                      onChange={(e) => toggle(i, e.currentTarget.checked)}
                    />
                    <span className="min-w-14.5 shrink-0 font-mono text-ui-sm whitespace-nowrap text-text-muted">{r.key ?? IMPORT_COPY.noKey}</span>
                    <span className="min-w-0 flex-1 truncate" title={r.title}>
                      {r.title}
                    </span>
                    <span className="w-12.5 shrink-0 truncate text-text-muted" title={r.typeLabel}>
                      {r.typeLabel || NONE}
                    </span>
                    <span className="w-14 shrink-0 truncate text-text-muted" title={r.priorityLabel}>
                      {r.priorityLabel || NONE}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
            <div className="mt-4 flex items-center gap-2.5 text-ui-base text-text-muted">
              <span id={`ticket-import-into-${projectId}`}>{IMPORT_COPY.into}</span>
              <Select value={column} onValueChange={(v) => setColumn(v === "todo" ? "todo" : "backlog")}>
                <SelectTrigger data-testid="ticket-import-column" aria-labelledby={`ticket-import-into-${projectId}`} size="xs" className="border-control-ring text-ui-base">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {COLUMNS.map((c) => (
                    <SelectItem key={c.value} value={c.value}>
                      {c.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </>
        ) : (
          <>
            <label
              data-testid="ticket-import-drop"
              data-over={over ? "true" : undefined}
              onDragOver={(e) => {
                e.preventDefault();
                setOver(true);
              }}
              onDragLeave={() => setOver(false)}
              onDrop={onDrop}
              className={cn(
                "mt-4.5 flex cursor-pointer flex-col items-center gap-1.5 rounded-lg border border-dashed border-control-ring px-5 py-8.5 text-center transition-colors focus-within:ring-3 focus-within:ring-ring/50 hover:bg-s3-fill",
                over && "bg-s3-fill",
              )}
            >
              <Icon name="fileText" size="auto" aria-hidden="true" className="size-6 text-text-muted" />
              <span className="mt-1.5 text-ui-md font-semibold text-text">{IMPORT_COPY.drop}</span>
              <span className="text-ui-sm text-text-muted">
                {IMPORT_COPY.or} <span className="text-text underline underline-offset-3">{IMPORT_COPY.choose}</span>
              </span>
              <input
                data-testid="ticket-import-file"
                type="file"
                accept=".csv,text/csv"
                aria-label={`${IMPORT_COPY.drop} ${IMPORT_COPY.or} ${IMPORT_COPY.choose}`}
                className="sr-only"
                onChange={(e) => read(e.currentTarget.files?.[0])}
              />
            </label>
            {parsed !== null ? (
              <p data-testid="ticket-import-error" role="alert" className="mt-3 text-ui-base text-status-danger">
                {parsed.error}
              </p>
            ) : null}
            <h3 className="mt-3.5 text-ui-sm text-text-muted">{IMPORT_COPY.where}</h3>
            <dl>
              {(tracker === null ? TRACKER_SOURCES : [tracker]).map((s) => (
                <div key={s} data-testid="ticket-import-where" className="flex h-10 items-center gap-3 text-ui-base">
                  <dt className="w-13 font-medium text-text">{BOARD_SOURCE_NAME[s]}</dt>
                  <dd className="text-text-muted">{EXPORT_PATH[s]}</dd>
                </div>
              ))}
            </dl>
          </>
        )}

        <DialogFooter className="mt-5.5">
          {summary !== null ? (
            <>
              <Button type="button" variant="ghost" className={cn(dialogAction, "text-text-muted")} data-testid="ticket-import-again" onClick={reset}>
                {IMPORT_COPY.again}
              </Button>
              <Button type="button" variant="primary" className={dialogAction} data-testid="ticket-import-done" onClick={close}>
                {IMPORT_COPY.done}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" className={cn(dialogAction, "text-text-muted")} data-testid="ticket-import-cancel" onClick={close}>
                {IMPORT_COPY.cancel}
              </Button>
              {parsed?.ok ? (
                <Button type="button" variant="primary" className={dialogAction} data-testid="ticket-import-submit" disabled={busy || chosen.length === 0} onClick={onImport}>
                  {IMPORT_COPY.import(chosen.length)}
                </Button>
              ) : null}
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
