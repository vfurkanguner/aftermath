import type { BoardMetrics, BoardReport, BoardReports, CardMetrics } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";
import {
  cardsBehind,
  findingRows,
  loadMetrics,
  loadReports,
  METRICS_RANGE_LABELS,
  METRICS_RANGES,
  type MetricsRange,
  panelNumbers,
  problemRows,
  riskRows,
  priorityRows,
  bugRows,
  setReportTaskEnabled,
  stallRows,
} from "@/data/board-metrics";
import type { ActiveChat } from "@/dock/dock-store";
import { agoText } from "@/scm/scm-view";
import { openCardTarget } from "@/spotlight/openers";
import { onTabClosed, type SideTab } from "../side-tabs-store";

/*
 * Metrics 2 (roadmap C4): the side panel's Metrics tab: the current project's board numbers for
 * Today, 7 days or 30 days (first-pass yield, merged / reverted / stuck, waits from review approved
 * to test and to merged, test time by scope, $, rate-limit pauses, the top stall reasons), each
 * opening the list of cards behind it; first-pass yield and $ by risk level; and the daily report (its newest one, earlier ones, and the
 * switch of its scheduled task).
 */

export const METRICS_KIND_TITLE = "Metrics";

/** Per tab, the range picked and the number opened: kept while the tab is hidden. */
const memory = new Map<string, { range: MetricsRange; open: string | null }>();
onTabClosed((tab) => {
  if (tab.kind === "metrics") memory.delete(tab.id);
});

type State<T> = { readonly load: "loading" } | { readonly load: "failed" } | { readonly load: "done"; readonly value: T };

function CardList({ cards, projectId }: { cards: readonly CardMetrics[]; projectId: string }) {
  if (cards.length === 0) return <p className="px-3 py-2 text-ui-sm text-text-muted">No cards.</p>;
  return (
    <ul data-testid="metrics-cards" className="flex flex-col py-1">
      {cards.map((c) => (
        <li key={c.cardId}>
          <button
            type="button"
            data-testid="metrics-card"
            data-card-id={c.cardId}
            disabled={c.recorded}
            title={c.recorded ? "This card was deleted" : "Open the card"}
            onClick={() => openCardTarget(c.cardId, projectId)}
            className="flex w-full items-center gap-2 rounded-md px-3 py-1 text-left text-ui-sm text-text hover:bg-surface-2 disabled:cursor-default disabled:text-text-muted disabled:hover:bg-transparent"
          >
            <Icon name="card" />
            <span className="min-w-0 flex-1 truncate">{c.title}</span>
            <span className="shrink-0 text-ui-xs text-text-muted">{c.recorded ? "deleted" : c.column.replace("_", " ")}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Numbers({ m, open, onOpen }: { m: BoardMetrics; open: string | null; onOpen: (key: string | null) => void }) {
  const numbers = panelNumbers(m);
  const stalls = stallRows(m);
  const risks = riskRows(m);
  const priorities = priorityRows(m);
  const bugs = bugRows(m);
  const findings = findingRows(m);
  const problems = problemRows(m);
  const opened = open === null ? null : cardsBehind(m, open);
  const toggle = (key: string) => onOpen(open === key ? null : key);
  return (
    <div className="flex flex-col gap-3 p-3">
      <div className="grid grid-cols-2 gap-2">
        {numbers.map((n) => (
          <button
            key={n.id}
            type="button"
            data-testid="metrics-number"
            data-metric={n.id}
            aria-pressed={n.link !== null && open === n.link}
            disabled={n.link === null}
            onClick={() => (n.link === null ? undefined : toggle(n.link))}
            className="flex flex-col items-start gap-0.5 rounded-lg border border-border px-3 py-2 text-left hover:bg-surface-2 disabled:cursor-default disabled:hover:bg-transparent aria-pressed:border-accent aria-pressed:bg-surface-2"
          >
            <span className="text-ui-xs text-text-muted">{n.label}</span>
            <span data-testid="metrics-value" className="text-ui-lg font-medium tabular-nums text-text">
              {n.value}
            </span>
            {n.hint === null ? null : <span className="text-ui-xs text-text-muted">{n.hint}</span>}
          </button>
        ))}
      </div>
      {opened === null ? null : (
        <div className="rounded-lg border border-border">
          <CardList cards={opened} projectId={m.projectId} />
        </div>
      )}
      {risks.length === 0 ? null : (
        <section aria-label="By risk level" data-testid="metrics-risk" className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-text">By risk level</h3>
          <table className="w-full text-ui-sm">
            <thead>
              <tr className="text-left text-ui-xs text-text-muted">
                <th className="px-2 py-1 font-normal">Level</th>
                <th className="px-2 py-1 text-right font-normal">Cards</th>
                <th className="px-2 py-1 text-right font-normal">First pass</th>
                <th className="px-2 py-1 text-right font-normal">Per finished card</th>
              </tr>
            </thead>
            <tbody>
              {risks.map((r) => (
                <tr key={r.level} data-testid="metrics-risk-row" data-level={r.level} title={`${r.spent} spent`}>
                  <td className="px-2 py-1 text-text">{r.label}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{r.cards}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{r.firstPass}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{r.perCard}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {priorities.length === 0 ? null : (
        <section aria-label="Time to start by priority" data-testid="metrics-priority" className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-text">Time to start by priority</h3>
          <table className="w-full text-ui-sm">
            <thead>
              <tr className="text-left text-ui-xs text-text-muted">
                <th className="px-2 py-1 font-normal">Priority</th>
                <th className="px-2 py-1 text-right font-normal">Cards</th>
                <th className="px-2 py-1 text-right font-normal">Started</th>
                <th className="px-2 py-1 text-right font-normal">Median wait</th>
              </tr>
            </thead>
            <tbody>
              {priorities.map((p) => (
                <tr key={p.priority} data-testid="metrics-priority-row" data-priority={p.priority} title={`p90 ${p.p90}`}>
                  <td className="px-2 py-1 text-text">{p.label}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{p.cards}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{p.started}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{p.median}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {bugs.length === 0 ? null : (
        <section aria-label="Bugs" data-testid="metrics-bugs" className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-text">Bugs</h3>
          <ul className="flex flex-col">
            {bugs.map((b) => (
              <li key={b.cardId} data-testid="metrics-bug" data-traced={b.causedBy.length > 0 ? "true" : "false"}>
                <button
                  type="button"
                  title="Open the card"
                  onClick={() => openCardTarget(b.cardId, m.projectId)}
                  className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1 text-left text-ui-sm hover:bg-surface-2"
                >
                  <span className="min-w-0 truncate text-text">{b.title}</span>
                  <span className="text-ui-xs text-text-muted">
                    {b.causedBy.length === 0 ? "Cause not traced" : `Caused by ${b.causedBy.map((c) => `“${c.title}”`).join(", ")}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {findings.length === 0 ? null : (
        <section aria-label="Review findings" data-testid="metrics-findings" className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-text">Review findings</h3>
          <table className="w-full text-ui-sm">
            <thead>
              <tr className="text-left text-ui-xs text-text-muted">
                <th className="px-2 py-1 font-normal">Severity</th>
                <th className="px-2 py-1 text-right font-normal">Left open</th>
                <th className="px-2 py-1 text-right font-normal">Follow-up</th>
                <th className="px-2 py-1 text-right font-normal">Led to a change</th>
              </tr>
            </thead>
            <tbody>
              {findings.map((f) => (
                <tr
                  key={f.severity}
                  data-testid="metrics-finding-row"
                  data-severity={f.severity}
                  title={`${f.worked}${f.note > 0 ? ` · ${f.note} kept in the progress note` : ""}`}
                >
                  <td className="px-2 py-1 text-text">{f.severity}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{f.raised}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{f.followUp}</td>
                  <td className="px-2 py-1 text-right tabular-nums text-text">{f.ledToChange}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {problems.length === 0 ? null : (
        <section aria-label="Harness problems" data-testid="metrics-problems" className="flex flex-col gap-1">
          <h3 className="text-ui-sm font-medium text-text">Harness problems</h3>
          <ul className="flex flex-col">
            {problems.map((p) => (
              <li key={p.id} data-testid="metrics-problem" data-kind={p.kind}>
                <button
                  type="button"
                  title={`${p.meaning}: open the card`}
                  onClick={() => openCardTarget(p.cardId, m.projectId)}
                  className="flex w-full flex-col items-start gap-0.5 rounded-md px-2 py-1 text-left text-ui-sm hover:bg-surface-2"
                >
                  <span className="flex w-full items-center gap-2">
                    <span className="shrink-0 rounded bg-surface-2 px-1 text-ui-xs text-text-muted">{p.kind}</span>
                    <span className="min-w-0 flex-1 truncate text-text">{p.cardTitle}</span>
                    <span className="shrink-0 text-ui-xs text-text-muted">{agoText(Date.parse(p.at), Date.parse(m.at))}</span>
                  </span>
                  <span className="line-clamp-2 text-ui-xs text-text-muted">{p.message}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label="Top stall reasons" className="flex flex-col gap-1">
        <h3 className="text-ui-sm font-medium text-text">Top stall reasons</h3>
        {stalls.length === 0 ? (
          <p className="text-ui-sm text-text-muted">No stalls in this period.</p>
        ) : (
          <ul className="flex flex-col">
            {stalls.map((s) => (
              <li key={s.reason}>
                <button
                  type="button"
                  data-testid="metrics-stall"
                  data-reason={s.reason}
                  aria-pressed={open === s.link}
                  onClick={() => toggle(s.link)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-ui-sm hover:bg-surface-2 aria-pressed:bg-surface-2"
                >
                  <span className="min-w-0 flex-1 truncate text-text">{s.reason}</span>
                  <span className="text-ui-xs text-text-muted">
                    {s.ownerActed > 0 ? `you acted ${s.ownerActed} · ` : ""}
                    {s.median === null ? "" : `median ${s.median} · `}
                  </span>
                  <span className="tabular-nums text-text">×{s.count}</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function ReportCard({ report, now }: { report: BoardReport; now: number }) {
  return (
    <article data-testid="metrics-report" data-report-id={report.id} className="flex flex-col gap-1 rounded-lg border border-border px-3 py-2">
      <header className="flex items-baseline gap-2">
        <span data-testid="metrics-report-headline" className="min-w-0 flex-1 text-ui-md font-medium text-text">
          {report.headline}
        </span>
        <span className="shrink-0 text-ui-xs text-text-muted">{agoText(Date.parse(report.at), now)}</span>
      </header>
      <p data-testid="metrics-report-text" className="whitespace-pre-wrap text-ui-sm text-text-muted">
        {report.text}
      </p>
    </article>
  );
}

function Reports({ state, onToggle }: { state: State<BoardReports>; onToggle: (enabled: boolean) => void }) {
  const [olderOpen, setOlderOpen] = useState(false);
  if (state.load !== "done") return null;
  const { reports, task } = state.value;
  const now = Date.now();
  const [newest, ...older] = reports;
  return (
    <section aria-label="Daily report" data-testid="metrics-reports" className="flex flex-col gap-2 border-t border-border p-3">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 text-ui-sm font-medium text-text">Daily report</h3>
        {task === null ? (
          <span className="text-ui-xs text-text-muted">Its scheduled task was deleted</span>
        ) : (
          <label className="flex items-center gap-2 text-ui-xs text-text-muted">
            {task.words}
            <Switch data-testid="metrics-report-switch" checked={task.enabled} onCheckedChange={onToggle} aria-label="Send the daily report" />
          </label>
        )}
      </div>
      {newest === undefined ? (
        <p className="text-ui-sm text-text-muted">No report yet. The first one comes at its next scheduled time.</p>
      ) : (
        <ReportCard report={newest} now={now} />
      )}
      {older.length === 0 ? null : (
        <>
          <button type="button" className="self-start text-ui-xs text-text-muted hover:text-text" onClick={() => setOlderOpen(!olderOpen)}>
            {olderOpen ? "Hide earlier reports" : `Earlier reports (${older.length})`}
          </button>
          {olderOpen ? older.map((r) => <ReportCard key={r.id} report={r} now={now} />) : null}
        </>
      )}
    </section>
  );
}

export function MetricsTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const mem = memory.get(tab.id) ?? { range: "7d" as MetricsRange, open: null };
  if (!memory.has(tab.id)) memory.set(tab.id, mem);
  const [range, setRange] = useState<MetricsRange>(mem.range);
  const [open, setOpen] = useState<string | null>(mem.open);
  const [metrics, setMetrics] = useState<State<BoardMetrics>>({ load: "loading" });
  const [reports, setReports] = useState<State<BoardReports>>({ load: "loading" });
  const [tick, setTick] = useState(0);
  const projectId = chat.projectId;
  /** The project the held numbers and reports are of. */
  const shownFor = useRef(projectId);

  useEffect(() => {
    let live = true;
    // Another project: nothing of the last one stays on screen (its numbers, its report and its
    // switch, which would turn off that project's task) while this one's load runs or fails.
    const switched = shownFor.current !== projectId;
    shownFor.current = projectId;
    if (switched) {
      setReports({ load: "loading" });
      setOpen(null);
    }
    setMetrics((s) => (!switched && s.load === "done" ? s : { load: "loading" }));
    void loadMetrics(projectId, range).then((r) => {
      if (live) setMetrics(r.ok ? { load: "done", value: r.value } : { load: "failed" });
    });
    void loadReports(projectId).then((r) => {
      if (live) setReports(r.ok ? { load: "done", value: r.value } : { load: "failed" });
    });
    return () => {
      live = false;
    };
  }, [projectId, range, tick]);

  const pickRange = (v: string) => {
    const next = (METRICS_RANGES as readonly string[]).includes(v) ? (v as MetricsRange) : "7d";
    mem.range = next;
    mem.open = null;
    setOpen(null);
    setRange(next);
  };
  const openNumber = (key: string | null) => {
    mem.open = key;
    setOpen(key);
  };
  const toggleReports = useCallback(
    (enabled: boolean) => {
      if (reports.load !== "done" || reports.value.task === null) return;
      void setReportTaskEnabled(reports.value.task.id, enabled).then((ok) => {
        if (!ok) pushNoticeToast(enabled ? "Couldn't turn the daily report on" : "Couldn't turn the daily report off");
        setTick((n) => n + 1);
      });
    },
    [reports],
  );

  return (
    <div data-testid="metrics-tab" data-range={range} data-load={metrics.load} className="flex h-full min-h-0 flex-col">
      <Toolbar aria-label="Metrics" className="border-b border-border">
        <ToolbarGroup>
          <SegmentedControl aria-label="Period" data-testid="metrics-range" value={range} onValueChange={pickRange}>
            {METRICS_RANGES.map((r) => (
              <SegmentedControlItem key={r} value={r} data-testid={`metrics-range-${r}`}>
                {METRICS_RANGE_LABELS[r]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </ToolbarGroup>
        <ToolbarGroup className="ml-auto">
          <ToolbarButton aria-label="Refresh" data-testid="metrics-refresh" onClick={() => setTick((n) => n + 1)}>
            <Icon name="refresh" />
          </ToolbarButton>
        </ToolbarGroup>
      </Toolbar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {metrics.load === "loading" ? (
          <div className="flex justify-center p-6">
            <Spinner />
          </div>
        ) : metrics.load === "failed" ? (
          <EmptyState icon="activity" title="The numbers could not be read" description="Only the owner reads a board's metrics. Try Refresh." />
        ) : metrics.value.cards.length === 0 ? (
          <EmptyState icon="activity" title="No cards in this period" description="The numbers fill in as cards move through the board." />
        ) : (
          <Numbers m={metrics.value} open={open} onOpen={openNumber} />
        )}
        <Reports state={reports} onToggle={toggleReports} />
      </div>
    </div>
  );
}
