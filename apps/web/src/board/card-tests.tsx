import {
  type BoardCard,
  type SandboxSkips,
  sandboxSkipsCopy,
  SET_UP_E2E_COPY,
  setUpE2eMissingCopy,
  TESTS_FAILED_COPY,
  TESTS_PASSED_COPY,
  type TestFailure,
  type TestReport,
  type QuarantinedTest,
  type TestSkip,
} from "@aftermath/contracts";
import { memo, type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon, type IconName } from "@/components/ui/icon";
import { StatusBadge, type StatusTone } from "@/components/ui/status";
import { openCardThread, openTestReport, setUpE2e } from "@/data/board";
import { call } from "@/data/connection";
import { pathLinesIn } from "@/side/editor/editor-view";
import { openInEditorLater } from "@/side/editor/open-later";
import { cn } from "@/lib/utils";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { formatDuration, skippedCount } from "./test-counts";
import {
  clippedMessage,
  messageIsLong,
  moreFailingText,
  moreFlakyText,
  moreNotNamedText,
  NAME_SEPARATOR,
  splitTestName,
} from "./test-messages";

export { formatDuration, passedMeta, reportCounts, skippedCount } from "./test-counts";
/*
 * The card drawer's Tests tab (phase 13; UI 5 layout): the newest test report Aftermath kept, as
 * stat chips (passed, failed, skipped, flaky), its duration and slot, the failing tests as cards
 * (spec › test, the message in a mono block folded to six lines, the screenshot as a thumbnail),
 * the failures that fail on main too, the test error of a card that could not run its suite, and
 * the report's actions. Every name and message is the output of agent-written tests: it is shown
 * as plain text (no markdown, no HTML, nothing that links or loads), capped until the owner asks
 * for all of it. Screenshots come only from a `/files?cap=` grant of Aftermath's kept copy, which
 * the server checks against the card's own report.
 */

/** The kept HTML report's file name (`<dataDir>/test-reports/<runId>/report.html`). */
const HTML_REPORT_SUFFIX = ".html";
const COPY = {
  testError: "Test error",
  openReport: "Open report",
  noHtmlReport: "This project writes no HTML report. Add e2e's htmlReporter() to its config to get one.",
  showAll: "Show all",
  showLess: "Show less",
  setUpBusy: "Asking the agent…",
  flaky: "Flaky (passed on retry)",
  failures: "Failures",
  preExisting: "Pre-existing on main",
  preExistingHint: "These fail at main's head too: they do not count against this change.",
  skipped: "Skipped",
  quarantined: "Quarantined",
  quarantinedHint: "Known-flaky tests: they run and are reported here, but never block the card. Each has its own fix card.",
  wholeSuite: "whole suite",
  affected: "affected tests",
  incomplete: "incomplete: time budget",
  enlarge: "Show the screenshot full size",
  shrink: "Show the screenshot small",
} as const;

/** A flaky test's first failure, in one line (the whole message is in the report). */
const firstLine = (message: string): string => message.split("\n").find((l) => l.trim() !== "")?.trim() ?? message;

/**
 * What a project without an e2e setup lacks (no config file, no E2E command), read from its test
 * settings while the set-up action shows; null until known (or when they cannot be read).
 */
function useSetUpMissing(projectId: string, active: boolean): string | null {
  const [missing, setMissing] = useState<string | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void call((c) => c.GetTestSettings({ projectId })).then((r) => {
      if (live) setMissing(r.ok ? setUpE2eMissingCopy(r.value) : null);
    });
    return () => {
      live = false;
    };
  }, [projectId, active]);
  return active ? missing : null;
}

const FailureShot = memo(function FailureShot({ cardId, path, name }: { cardId: string; path: string; name: string }) {
  const [large, setLarge] = useState(false);
  const source = { kind: "test-screenshot", cardId, path } as const;
  const grant = useMediaGrant(source);
  if (grant.state !== "ready" || grant.grant.kind !== "image") return null;
  return (
    <button
      type="button"
      data-testid="drawer-test-shot-toggle"
      aria-expanded={large}
      aria-label={large ? COPY.shrink : COPY.enlarge}
      onClick={() => setLarge((v) => !v)}
      className="w-fit max-w-full rounded-md focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <img
        src={grant.src}
        alt={`Screenshot: ${name}`}
        data-testid="drawer-test-shot"
        onError={() => mediaLoadFailed(source, grant.src)}
        className={cn(
          "w-auto max-w-full rounded-md border border-border object-contain object-left-top",
          large ? "max-h-96" : "max-h-28",
        )}
      />
    </button>
  );
});

function TestName({ name }: { name: string }) {
  const { spec, test } = splitTestName(name);
  return (
    <span data-testid="drawer-test-name" className="flex min-w-0 flex-col gap-0.5">
      {/* The text reads as the whole name (`spec › test`); the spec sits on its own quiet line. */}
      {spec !== null ? <span className="font-mono text-ui-sm break-all text-text-muted">{`${spec}${NAME_SEPARATOR.trimEnd()}`}</span> : null}
      <span className="text-ui-base font-medium break-words text-text">{spec !== null ? ` ${test}` : test}</span>
    </span>
  );
}

function FailureCard({
  cardId,
  threadId,
  projectId,
  failure,
  preExisting = false,
}: {
  cardId: string;
  threadId: string | null;
  projectId: string;
  failure: TestFailure;
  preExisting?: boolean;
}) {
  const [all, setAll] = useState(false);
  const long = messageIsLong(failure.message);
  const refs = threadId === null ? [] : pathLinesIn(failure.message);
  return (
    <Card
      data-testid={preExisting ? "drawer-test-preexisting" : "drawer-test-failure"}
      className="flex-row gap-3 px-3 py-3"
    >
      <Icon
        name={preExisting ? "warning" : "failed"}
        size="md"
        weight="fill"
        className={cn("mt-0.5 shrink-0", preExisting ? "text-status-warning" : "text-status-danger")}
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <TestName name={failure.name} />
        {preExisting ? (
          <StatusBadge tone="warning" data-testid="drawer-test-preexisting-badge">
            {COPY.preExisting}
          </StatusBadge>
        ) : null}
        <pre
          data-testid="drawer-test-message"
          className="max-h-96 overflow-auto rounded-md border border-border bg-surface-2 px-2.5 py-2 font-mono text-ui-sm leading-relaxed break-words whitespace-pre-wrap text-text"
        >
          {all ? failure.message : clippedMessage(failure.message)}
        </pre>
        {long ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="drawer-test-message-more"
            aria-expanded={all}
            onClick={() => setAll((v) => !v)}
            className="w-fit text-ui-sm"
          >
            <Icon name={all ? "chevronUp" : "chevronDown"} size="sm" aria-hidden="true" />
            {all ? COPY.showLess : COPY.showAll}
          </Button>
        ) : null}
        {threadId !== null && refs.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {refs.map((r) => (
              <button
                key={`${r.path}:${r.line}`}
                type="button"
                data-testid="drawer-test-loc"
                title={`Open ${r.path}:${r.line} in the Editor`}
                onClick={() => {
                  openCardThread(threadId, projectId);
                  openInEditorLater({ threadId, path: r.path, line: r.line });
                }}
                className="min-h-6 w-fit max-w-full rounded-md border border-border bg-surface-2 px-2 py-0.5 text-left font-mono text-ui-sm break-all text-text hover:bg-control-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
              >
                {`${r.path}:${r.line}`}
              </button>
            ))}
          </div>
        ) : null}
        {failure.screenshot !== undefined ? <FailureShot cardId={cardId} path={failure.screenshot} name={failure.name} /> : null}
      </div>
    </Card>
  );
}

/**
 * A list of tests with a reason each (skips, flakes). `rowTestId` names each row, so a flaky test
 * never reads as a skip; `moreText` says what the cut part is.
 */
function TestList({
  testId,
  rowTestId,
  tests,
  more,
  moreText,
}: {
  testId: string;
  rowTestId: string;
  tests: ReadonlyArray<TestSkip>;
  more: number;
  moreText: (n: number) => string;
}) {
  if (tests.length === 0 && more === 0) return null;
  return (
    <ul data-testid={testId} className="flex flex-col gap-1.5">
      {tests.map((t, i) => (
        <li key={i} data-testid={rowTestId} className="max-w-[72ch] text-ui-base break-words text-text-muted">
          <span className="text-text">{t.name}</span>
          {` — ${t.reason}`}
        </li>
      ))}
      {more > 0 ? <li className="text-ui-base text-text-muted">{moreText(more)}</li> : null}
    </ul>
  );
}

/** How a quarantined test did in this run (exact copy). */
const QUARANTINE_STATUS_COPY: Readonly<Record<QuarantinedTest["status"], string>> = {
  passed: "passed here",
  failed: "failed here, not counted",
  flaky: "flaky here, not counted",
  "not-run": "not run here",
};
/** A quarantined test's line: why it is quarantined, then how it did here. */
export const quarantineReason = (q: QuarantinedTest): string =>
  [q.reason, q.since !== undefined ? `since ${q.since}` : null, QUARANTINE_STATUS_COPY[q.status]].filter((p) => p !== null).join(" · ");

const SKIP_ROW = "drawer-test-skip";
const FLAKY_ROW = "drawer-test-flaky-row";

/** One count as a chip: a mark, the number, the word (`2 passed`). */
function StatChip({ tone, icon, children, testId }: { tone: StatusTone; icon: IconName; children: ReactNode; testId: string }) {
  return (
    <StatusBadge tone={tone} data-testid={testId} className="h-7 px-2.5 text-ui-sm tabular-nums [&_svg]:size-icon-sm">
      <Icon name={icon} size="sm" aria-hidden="true" />
      {children}
    </StatusBadge>
  );
}

/** A titled group of the tab (Failures, Pre-existing on main, Flaky…). */
function Group({ title, icon, count, children, testId }: { title: string; icon: IconName; count?: number; children: ReactNode; testId?: string }) {
  return (
    <section aria-label={title} data-testid={testId} className="flex flex-col gap-2">
      <h4 className="inline-flex items-center gap-1.5 text-ui-base font-semibold text-text">
        <Icon name={icon} size="sm" className="text-text-muted" aria-hidden="true" />
        {title}
        {count !== undefined ? <span className="font-normal text-text-muted tabular-nums">{count}</span> : null}
      </h4>
      {children}
    </section>
  );
}

type Result = "passed" | "failed" | "error";
const RESULT_VIEW: Readonly<Record<Result, { readonly label: string; readonly tone: StatusTone; readonly icon: IconName }>> = {
  passed: { label: TESTS_PASSED_COPY, tone: "success", icon: "success" },
  failed: { label: TESTS_FAILED_COPY, tone: "danger", icon: "failed" },
  error: { label: COPY.testError, tone: "danger", icon: "error" },
};

/**
 * Shown when the card has a kept report or a test error. `card`: the live card (its badge and
 * last error decide the error line and the set-up action).
 */
export function CardTests({
  card,
  report,
  sandboxSkips = null,
  lastError,
  onError,
}: {
  card: BoardCard;
  report: TestReport | null;
  /** The tests the card's last passing merge check skipped in the sandbox. */
  sandboxSkips?: SandboxSkips | null;
  lastError: string | null;
  onError: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const errored = card.badge === "test-error";
  const setUp = errored && lastError === SET_UP_E2E_COPY;
  const missing = useSetUpMissing(card.projectId, setUp);
  if (report === null && !errored && sandboxSkips === null) return null;
  const result: Result = errored ? "error" : report !== null && report.failed > 0 ? "failed" : "passed";
  const view = RESULT_VIEW[result];
  const shown = report !== null && !errored ? report : null;
  const reportSkips = shown === null ? 0 : skippedCount(shown);
  const flaky = shown?.flaky ?? [];
  const preExisting = shown?.preExisting ?? [];
  const quarantine = shown?.quarantine ?? [];
  const html = report?.reportPath?.endsWith(HTML_REPORT_SUFFIX) === true;
  const act = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    const error = await fn();
    setBusy(false);
    if (error !== null) onError(error);
  };
  return (
    <section data-testid="drawer-tests" data-result={result} aria-label="Tests" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <StatusBadge tone={view.tone} className="h-6 px-2.5 text-ui-sm [&_svg]:size-icon-sm">
          <Icon name={view.icon} size="sm" aria-hidden="true" />
          <span data-testid="drawer-tests-result">{view.label}</span>
        </StatusBadge>
        {shown !== null ? (
          <span data-testid="drawer-tests-meta" className="inline-flex flex-wrap items-center gap-x-2 text-ui-base text-text-muted tabular-nums">
            <span className="inline-flex items-center gap-1">
              <Icon name="clock" size="sm" aria-hidden="true" />
              {formatDuration(shown.durationMs)}
            </span>
            {shown.slot !== undefined ? <span>{`· ${shown.slot === "whole-suite" ? COPY.wholeSuite : COPY.affected}`}</span> : null}
            {shown.incomplete !== undefined ? <span className="text-status-warning">{`· ${COPY.incomplete}`}</span> : null}
          </span>
        ) : null}
        {shown !== null && html ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-open-report"
            className="ml-auto"
            disabled={busy}
            onClick={() => void act(() => openTestReport(card.id))}
          >
            <Icon name="external" size="sm" aria-hidden="true" />
            {COPY.openReport}
          </Button>
        ) : null}
      </div>
      {shown !== null ? (
        <div data-testid="drawer-tests-counts" className="flex flex-wrap items-center gap-1.5">
          <StatChip tone="success" icon="success" testId="drawer-tests-passed-count">{`${shown.passed} passed`}</StatChip>
          <StatChip tone={shown.failed > 0 ? "danger" : "neutral"} icon="failed" testId="drawer-tests-failed-count">
            {`${shown.failed} failed`}
          </StatChip>
          {reportSkips > 0 ? (
            <StatChip tone="neutral" icon="skipped" testId="drawer-tests-skipped-count">{`${reportSkips} skipped`}</StatChip>
          ) : null}
          {flaky.length + (shown.flakyOmitted ?? 0) > 0 ? (
            <StatChip tone="warning" icon="refresh" testId="drawer-tests-flaky-count">
              {`${flaky.length + (shown.flakyOmitted ?? 0)} flaky`}
            </StatChip>
          ) : null}
        </div>
      ) : null}
      {setUp && missing !== null ? (
        <p data-testid="drawer-set-up-missing" className="max-w-[72ch] text-ui-base text-text">
          {missing}
        </p>
      ) : null}
      {setUp ? (
        <span>
          <Button
            type="button"
            size="sm"
            variant="default"
            data-testid="drawer-set-up-e2e"
            disabled={busy}
            onClick={() => void act(() => setUpE2e(card.id))}
          >
            <Icon name="settings" size="sm" aria-hidden="true" />
            {busy ? COPY.setUpBusy : SET_UP_E2E_COPY}
          </Button>
        </span>
      ) : null}
      {shown !== null && shown.failures.length > 0 ? (
        <Group title={COPY.failures} icon="failed" count={shown.failed}>
          <ol data-testid="drawer-test-failures" className="flex flex-col gap-2">
            {shown.failures.map((failure, i) => (
              <li key={i}>
                <FailureCard cardId={card.id} threadId={card.threadId} projectId={card.projectId} failure={failure} />
              </li>
            ))}
          </ol>
          {shown.failuresOmitted !== undefined ? (
            <p data-testid="drawer-test-omitted" className="text-ui-base text-text-muted">
              {moreFailingText(shown.failuresOmitted)}
            </p>
          ) : null}
        </Group>
      ) : null}
      {preExisting.length > 0 ? (
        <Group title={COPY.preExisting} icon="warning" count={preExisting.length + (shown?.preExistingOmitted ?? 0)} testId="drawer-test-preexisting-group">
          <p className="max-w-[72ch] text-ui-base text-text-muted">{COPY.preExistingHint}</p>
          <ol className="flex flex-col gap-2">
            {preExisting.map((failure, i) => (
              <li key={i}>
                <FailureCard cardId={card.id} threadId={card.threadId} projectId={card.projectId} failure={failure} preExisting />
              </li>
            ))}
          </ol>
          {(shown?.preExistingOmitted ?? 0) > 0 ? (
            <p data-testid="drawer-test-preexisting-omitted" className="text-ui-base text-text-muted">
              {moreFailingText(shown?.preExistingOmitted ?? 0)}
            </p>
          ) : null}
        </Group>
      ) : null}
      {flaky.length > 0 ? (
        <div data-testid="drawer-test-flaky">
          <Group title={COPY.flaky} icon="refresh">
            <TestList
              testId="drawer-test-flaky-list"
              rowTestId={FLAKY_ROW}
              tests={flaky.map((f) => ({ name: f.name, reason: firstLine(f.message) }))}
              more={shown?.flakyOmitted ?? 0}
              moreText={moreFlakyText}
            />
          </Group>
        </div>
      ) : null}
      {quarantine.length > 0 ? (
        <div data-testid="drawer-test-quarantine">
          <Group title={COPY.quarantined} icon="warning" count={quarantine.length}>
            <p className="max-w-[72ch] text-ui-base text-text-muted">{COPY.quarantinedHint}</p>
            <TestList
              testId="drawer-test-quarantine-list"
              rowTestId="drawer-test-quarantine-row"
              tests={quarantine.map((q) => ({ name: q.name, reason: quarantineReason(q) }))}
              more={0}
              moreText={moreNotNamedText}
            />
          </Group>
        </div>
      ) : null}
      {shown !== null && reportSkips > 0 ? (
        <Group title={COPY.skipped} icon="skipped" count={reportSkips}>
          <TestList
            testId="drawer-test-skips"
            rowTestId={SKIP_ROW}
            tests={shown.skipped ?? []}
            more={shown.skippedOmitted ?? 0}
            moreText={moreNotNamedText}
          />
        </Group>
      ) : null}
      {sandboxSkips !== null ? (
        <div data-testid="drawer-sandbox-skips">
          <Group title={sandboxSkipsCopy(sandboxSkips.count)} icon="skipped">
            <TestList
              testId="drawer-sandbox-skip-list"
              rowTestId={SKIP_ROW}
              tests={sandboxSkips.tests}
              more={Math.max(0, sandboxSkips.count - sandboxSkips.tests.length)}
              moreText={moreNotNamedText}
            />
          </Group>
        </div>
      ) : null}
      {shown !== null && !html ? (
        <p data-testid="drawer-report-note" className="max-w-[72ch] text-ui-base text-text-muted">
          {COPY.noHtmlReport}
        </p>
      ) : null}
    </section>
  );
}
