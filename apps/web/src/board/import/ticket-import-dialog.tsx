import { IMPORT_MAX, type ImportColumn, type ImportSummary, importSummaryText, type TrackerSource } from "@aftermath/contracts";
import { type DragEvent, useCallback, useState } from "react";
import { BOARD_SOURCE_NAME, SourceGlyph } from "@/components/source-logos";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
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
 * Since the 2026-12-14 design sync the board's Import button asks first which tracker: the dialog
 * then names it, and a CSV from the other tracker is refused (it says which one it is). The other
 * way in is an agent: asked in a chat, it reads tickets with the owner's own Atlassian or Linear
 * connector and puts them on the board (`board_create_card` with `source`).
 */

/** Where each tracker's CSV export is. */
const EXPORT_PATH: Readonly<Record<TrackerSource, string>> = {
  jira: "Jira (Issues → Export → CSV)",
  linear: "Linear (Export → CSV)",
};

export const IMPORT_COPY = {
  title: (tracker: TrackerSource | null) => (tracker === null ? "Import tickets" : `Import from ${BOARD_SOURCE_NAME[tracker]}`),
  description: (tracker: TrackerSource | null) =>
    tracker === null
      ? `Drop a CSV exported from ${EXPORT_PATH.jira} or ${EXPORT_PATH.linear}. Aftermath reads the file once and never connects to Jira or Linear.`
      : `Drop a CSV exported from ${EXPORT_PATH[tracker]}. Aftermath reads the file once and never connects to ${BOARD_SOURCE_NAME[tracker]}.`,
  agent: (tracker: TrackerSource | null) =>
    `Or ask an agent in a thread: it reads the tickets with your ${tracker === null ? "Atlassian or Linear" : tracker === "jira" ? "Atlassian" : "Linear"} connector and adds them to the board.`,
  otherTracker: (found: TrackerSource, asked: TrackerSource) =>
    `This is a ${BOARD_SOURCE_NAME[found]} export, not a ${BOARD_SOURCE_NAME[asked]} one. Choose ${BOARD_SOURCE_NAME[found]} under Import, or drop a ${BOARD_SOURCE_NAME[asked]} CSV.`,
  drop: "Drop a CSV file here, or choose one",
  choose: "Choose file",
  into: "Add new cards to",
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

/** The file as read, refused when it comes from the other tracker than the one asked for. */
export const forTracker = (parsed: ParsedTickets, tracker: TrackerSource | null): ParsedTickets =>
  parsed.ok && tracker !== null && parsed.source !== tracker ? { ok: false, error: IMPORT_COPY.otherTracker(parsed.source, tracker) } : parsed;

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
        const next = forTracker(parseTicketCsv(text), tracker);
        setParsed(next);
        setChecked(initialChecks(next));
      });
    },
    [tracker],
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

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
      <DialogContent data-testid="ticket-import" data-tracker={tracker ?? undefined} className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {tracker !== null ? <SourceGlyph source={tracker} /> : null}
            {IMPORT_COPY.title(tracker)}
          </DialogTitle>
          <DialogDescription>{IMPORT_COPY.description(tracker)}</DialogDescription>
        </DialogHeader>

        {summary !== null ? (
          <p data-testid="ticket-import-summary" role="status" className="rounded-md bg-surface-2 px-3 py-2 text-ui-base text-text">
            {importSummaryText(summary)}
          </p>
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
                "flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border px-4 py-6 text-ui-base text-text-muted transition-colors hover:bg-surface-2 focus-within:ring-3 focus-within:ring-ring/50",
                over && "bg-surface-2 text-text",
              )}
            >
              <Icon name="fileData" aria-hidden="true" />
              <span>{fileName === "" ? IMPORT_COPY.drop : fileName}</span>
              <input
                data-testid="ticket-import-file"
                type="file"
                accept=".csv,text/csv"
                aria-label={IMPORT_COPY.choose}
                className="sr-only"
                onChange={(e) => read(e.currentTarget.files?.[0])}
              />
            </label>

            {parsed !== null && !parsed.ok ? (
              <p data-testid="ticket-import-error" role="alert" className="text-ui-sm text-status-danger">
                {parsed.error}
              </p>
            ) : null}

            {parsed?.ok ? (
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2 text-ui-sm text-text-muted">
                  <SourceGlyph source={parsed.source} />
                  <span data-testid="ticket-import-format" data-source={parsed.source}>
                    {`${BOARD_SOURCE_NAME[parsed.source]} · ${rows.length} ticket${rows.length === 1 ? "" : "s"}`}
                  </span>
                  {rows.length > IMPORT_MAX ? <span>{IMPORT_COPY.max}</span> : null}
                </div>
                <div className="max-h-72 overflow-auto rounded-md border border-border">
                  <table data-testid="ticket-import-preview" className="w-full text-left text-ui-sm">
                    <thead className="sticky top-0 bg-surface text-text-muted">
                      <tr>
                        <th className="w-8 px-2 py-1.5 font-normal">
                          <span className="sr-only">Import</span>
                        </th>
                        <th className="px-2 py-1.5 font-normal">Key</th>
                        <th className="px-2 py-1.5 font-normal">Title</th>
                        <th className="px-2 py-1.5 font-normal">Type</th>
                        <th className="px-2 py-1.5 font-normal">Priority</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r, i) => (
                        <tr key={`${i}-${r.ticket.key}`} data-testid="ticket-import-row" data-key={r.key ?? ""} className="border-t border-border">
                          <td className="px-2 py-1.5">
                            <input
                              type="checkbox"
                              data-testid="ticket-import-check"
                              aria-label={`Import ${r.key ?? r.title}`}
                              checked={checked.has(i)}
                              disabled={r.key === null}
                              onChange={(e) => toggle(i, e.currentTarget.checked)}
                              className="size-icon-sm accent-tint"
                            />
                          </td>
                          <td className="px-2 py-1.5 font-mono text-ui-xs whitespace-nowrap text-text-muted">{r.key ?? IMPORT_COPY.noKey}</td>
                          <td className="max-w-80 truncate px-2 py-1.5 text-text" title={r.title}>
                            {r.title}
                          </td>
                          <td className="px-2 py-1.5 whitespace-nowrap text-text-muted">{r.typeLabel || NONE}</td>
                          <td className="px-2 py-1.5 whitespace-nowrap text-text-muted">{r.priorityLabel || NONE}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="flex items-center gap-3 text-ui-sm text-text-muted">
                  <span id={`ticket-import-into-${projectId}`}>{IMPORT_COPY.into}</span>
                  <SegmentedControl
                    data-testid="ticket-import-column"
                    aria-labelledby={`ticket-import-into-${projectId}`}
                    value={column}
                    onValueChange={(v) => setColumn(v === "todo" ? "todo" : "backlog")}
                    className="h-7"
                  >
                    {COLUMNS.map((c) => (
                      <SegmentedControlItem key={c.value} value={c.value} className="h-6 px-2 text-ui-sm">
                        {c.label}
                      </SegmentedControlItem>
                    ))}
                  </SegmentedControl>
                </div>
              </div>
            ) : null}
            <p data-testid="ticket-import-agent" className="text-ui-sm text-text-muted">
              {IMPORT_COPY.agent(tracker)}
            </p>
          </>
        )}

        <DialogFooter>
          {summary !== null ? (
            <>
              <Button type="button" variant="outline" data-testid="ticket-import-again" onClick={reset}>
                {IMPORT_COPY.again}
              </Button>
              <Button type="button" variant="primary" data-testid="ticket-import-done" onClick={close}>
                {IMPORT_COPY.done}
              </Button>
            </>
          ) : (
            <>
              <Button type="button" variant="outline" data-testid="ticket-import-cancel" onClick={close}>
                {IMPORT_COPY.cancel}
              </Button>
              <Button
                type="button"
                variant="primary"
                data-testid="ticket-import-submit"
                disabled={busy || chosen.length === 0}
                onClick={onImport}
              >
                {IMPORT_COPY.import(chosen.length)}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
