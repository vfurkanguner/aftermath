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
  type TestSkip,
} from "@aftermath/contracts";
import { memo, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { RunLamp } from "@/components/run-lamp";
import { openTestReport, setUpE2e } from "@/data/board";
import { call } from "@/data/connection";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { reportCounts, skippedCount } from "./test-counts";

export { formatDuration, passedMeta, reportCounts, skippedCount } from "./test-counts";

/*
 * The card drawer's "Tests" section (phase 13): the newest test report Aftermath kept (counts,
 * duration, the failing tests with their messages and screenshots), the test error of a card that
 * could not run its suite, and the report's actions. Every name and message is the output of
 * agent-written tests: it is shown as plain text (no markdown, no HTML, nothing that links or
 * loads), capped until the owner asks for all of it. Screenshots come only from a `/files?cap=`
 * grant of Aftermath's kept copy, which the server checks against the card's own report.
 */

/** A failure message longer than this shows its first part until "Show all". */
const MESSAGE_SHOWN_MAX = 600;
/** The kept HTML report's file name (`<dataDir>/test-reports/<runId>/report.html`). */
const HTML_REPORT_SUFFIX = ".html";
const COPY = {
  title: "Tests",
  testError: "Test error",
  openReport: "Open report",
  noHtmlReport: "This project writes no HTML report. Add e2e's htmlReporter() to its config to get one.",
  showAll: "Show all",
  showLess: "Show less",
  setUpBusy: "Asking the agent…",
  flaky: "Flaky (passed on retry)",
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

const clipped = (text: string): string => (text.length <= MESSAGE_SHOWN_MAX ? text : `${text.slice(0, MESSAGE_SHOWN_MAX)}…`);

const FailureShot = memo(function FailureShot({ cardId, path, name }: { cardId: string; path: string; name: string }) {
  const source = { kind: "test-screenshot", cardId, path } as const;
  const grant = useMediaGrant(source);
  if (grant.state !== "ready" || grant.grant.kind !== "image") return null;
  return (
    <img
      src={grant.src}
      alt={`Screenshot: ${name}`}
      data-testid="drawer-test-shot"
      onError={() => mediaLoadFailed(source, grant.src)}
      className="mt-1 max-h-60 w-auto max-w-full rounded-md border border-border object-contain"
    />
  );
});

function FailureItem({ cardId, failure }: { cardId: string; failure: TestFailure }) {
  const [all, setAll] = useState(false);
  const long = failure.message.length > MESSAGE_SHOWN_MAX;
  return (
    <li data-testid="drawer-test-failure" className="flex flex-col gap-1">
      <span data-testid="drawer-test-name" className="text-[12px] break-words text-text">
        {failure.name}
      </span>
      <pre
        data-testid="drawer-test-message"
        className="max-h-80 overflow-auto rounded-md bg-surface-2 px-2 py-1.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap text-text-muted"
      >
        {all ? failure.message : clipped(failure.message)}
      </pre>
      {long ? (
        <span>
          <button
            type="button"
            data-testid="drawer-test-message-more"
            aria-expanded={all}
            onClick={() => setAll((v) => !v)}
            className="h-6 min-w-6 rounded px-1.5 text-[11px] text-text-muted hover:bg-surface-2 hover:text-text"
          >
            {all ? COPY.showLess : COPY.showAll}
          </button>
        </span>
      ) : null}
      {failure.screenshot !== undefined ? <FailureShot cardId={cardId} path={failure.screenshot} name={failure.name} /> : null}
    </li>
  );
}

function SkipList({ testId, tests, more }: { testId: string; tests: ReadonlyArray<TestSkip>; more: number }) {
  if (tests.length === 0 && more === 0) return null;
  return (
    <ul data-testid={testId} className="flex flex-col gap-0.5">
      {tests.map((t, i) => (
        <li key={i} data-testid="drawer-test-skip" className="text-[12px] break-words text-text-muted">
          <span className="text-text">{t.name}</span>
          {` — ${t.reason}`}
        </li>
      ))}
      {more > 0 ? <li className="text-[12px] text-text-muted">{`And ${more} more not named.`}</li> : null}
    </ul>
  );
}

type Result = "passed" | "failed" | "error";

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
  const reportSkips = report === null || errored ? 0 : skippedCount(report);
  const html = report?.reportPath?.endsWith(HTML_REPORT_SUFFIX) === true;
  const act = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    const error = await fn();
    setBusy(false);
    if (error !== null) onError(error);
  };
  return (
    <section data-testid="drawer-tests" data-result={result} className="flex flex-col gap-1.5">
      <h4 className="text-xs font-medium text-text-muted">{COPY.title}</h4>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-1.5 text-[12px] text-text">
          {result === "passed" ? null : <RunLamp state="failed" aria-hidden="true" />}
          <span data-testid="drawer-tests-result">
            {result === "error" ? COPY.testError : result === "failed" ? TESTS_FAILED_COPY : TESTS_PASSED_COPY}
          </span>
        </span>
        {report !== null && !errored ? (
          <span data-testid="drawer-tests-counts" className="font-mono text-[11px] text-text-muted">
            {reportCounts(report)}
          </span>
        ) : null}
      </div>
      {setUp && missing !== null ? (
        <p data-testid="drawer-set-up-missing" className="text-[12px] text-text-muted">
          {missing}
        </p>
      ) : null}
      {setUp ? (
        <span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-set-up-e2e"
            disabled={busy}
            onClick={() => void act(() => setUpE2e(card.id))}
          >
            {busy ? COPY.setUpBusy : SET_UP_E2E_COPY}
          </Button>
        </span>
      ) : null}
      {report !== null && !errored && report.failures.length > 0 ? (
        <ol data-testid="drawer-test-failures" className="flex flex-col gap-3">
          {report.failures.map((failure, i) => (
            <FailureItem key={i} cardId={card.id} failure={failure} />
          ))}
        </ol>
      ) : null}
      {report !== null && !errored && report.failuresOmitted !== undefined ? (
        <p data-testid="drawer-test-omitted" className="text-[12px] text-text-muted">
          {`And ${report.failuresOmitted} more failing ${report.failuresOmitted === 1 ? "test" : "tests"} in the report.`}
        </p>
      ) : null}
      {report !== null && !errored && (report.flaky ?? []).length > 0 ? (
        <div data-testid="drawer-test-flaky" className="flex flex-col gap-0.5">
          <p className="text-[12px] text-text">{COPY.flaky}</p>
          <SkipList
            testId="drawer-test-flaky-list"
            tests={(report.flaky ?? []).map((f) => ({ name: f.name, reason: firstLine(f.message) }))}
            more={report.flakyOmitted ?? 0}
          />
        </div>
      ) : null}
      {report !== null && reportSkips > 0 ? (
        <SkipList testId="drawer-test-skips" tests={report.skipped ?? []} more={report.skippedOmitted ?? 0} />
      ) : null}
      {sandboxSkips !== null ? (
        <div data-testid="drawer-sandbox-skips" className="flex flex-col gap-0.5">
          <p className="text-[12px] text-text">{sandboxSkipsCopy(sandboxSkips.count)}</p>
          <SkipList
            testId="drawer-sandbox-skip-list"
            tests={sandboxSkips.tests}
            more={Math.max(0, sandboxSkips.count - sandboxSkips.tests.length)}
          />
        </div>
      ) : null}
      {report !== null && !errored ? (
        html ? (
          <span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="drawer-open-report"
              disabled={busy}
              onClick={() => void act(() => openTestReport(card.id))}
            >
              {COPY.openReport}
            </Button>
          </span>
        ) : (
          <p data-testid="drawer-report-note" className="text-[12px] text-text-muted">
            {COPY.noHtmlReport}
          </p>
        )
      ) : null}
    </section>
  );
}
