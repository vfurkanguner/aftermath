import {
  type BoardCard,
  CREATE_SET_UP_E2E_CARD_COPY,
  LET_UNIT_TESTS_STAND_IN_COPY,
  type QuarantinedTest,
  type SandboxSkips,
  sandboxSkipsCopy,
  SET_UP_E2E_CARD_TITLE,
  SET_UP_E2E_COPY,
  setUpE2eCardBrief,
  setUpE2eMissingCopy,
  TESTS_FAILED_COPY,
  TESTS_PASSED_COPY,
  type TestFailure,
  type TestReport,
  type TestResultStatus,
} from "@aftermath/contracts";
import { memo, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { StatusBadge } from "@/components/ui/status";
import { createCard, findBoardCardByTitle, moveCard, openCardThread, openTestReport, setUpE2e } from "@/data/board";
import { ownerOnlyCopy } from "@/data/owner-only-errors";
import { call } from "@/data/connection";
import { remoteHost } from "@/remote/remote-config";
import { pathLinesIn } from "@/side/editor/editor-view";
import { openInEditorLater } from "@/side/editor/open-later";
import { cn } from "@/lib/utils";
import { mediaLoadFailed, useMediaGrant } from "@/media/grants";
import { DrawerSection } from "./card-drawer/drawer-section";
import { formatDuration } from "./test-counts";
import { BAR_SEGMENTS_MAX, type BarPart, barParts, passedOfTotal, type SpecRow, specFiles } from "./test-files";
import { clippedMessage, messageIsLong, moreFailingText, moreFlakyText, moreNotNamedText } from "./test-messages";

export { formatDuration, passedMeta, reportCounts, skippedCount } from "./test-counts";
/*
 * The card drawer's Tests tab (UI v2 `CardDrawer`, tests): the newest test report Aftermath kept,
 * as passed/total over a segmented bar with its duration, slot and machine; then every test under
 * its spec file, a failing one with its error inline (the message folded to six lines, its
 * path:line links, the screenshot as a thumbnail), a flaky one with its first attempt's line, a
 * skipped one with its reason; then the note on where it ran and what the sandbox skipped. A card
 * that could not run its suite shows its test error (and the set-up action). Every name and message
 * is the output of agent-written tests: it is shown as plain text (no markdown, no HTML, nothing
 * that links or loads), capped until the owner asks for all of it. Screenshots come only from a
 * `/files?cap=` grant of Aftermath's kept copy, which the server checks against the card's own report.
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
  setUpOr: "Or, without e2e in this card:",
  standInSaveFailed: "Could not save the setting.",
  preExisting: "Pre-existing on main",
  preExistingHint: "These fail at main's head too: they do not count against this change.",
  otherFailures: "Other failures",
  noSpec: "Outside any spec",
  quarantined: "Quarantined",
  quarantinedHint: "Known-flaky tests: they run and are reported here, but never block the card. Each has its own fix card.",
  wholeSuite: "whole suite",
  affected: "affected tests",
  incomplete: "incomplete: time budget",
  thisMac: "This Mac",
  ranHere: "Ran in this card's worktree.",
  enlarge: "Show the screenshot full size",
  shrink: "Show the screenshot small",
} as const;

const passedText = (total: number) => ` / ${total} passed`;
const moreTestsText = (n: number) => `And ${n} more ${n === 1 ? "test" : "tests"} in the report.`;

/** AFT-599: the line under the actions once "Create a Set up e2e card" made one. */
export const setUpCardCreatedCopy = (key: string): string => `Created ${key} in To do. Run this card's tests again once it is merged.`;
/** AFT-615: the line when the project already has an open Set up e2e card (none is made twice). */
export const setUpCardExistsCopy = (key: string): string =>
  `${key} already sets up e2e for this project. Run this card's tests again once it is merged.`;

/** AFT-615: the project's open Set up e2e card (not Done), if the board has one. */
const openSetUpE2eCard = (projectId: string): BoardCard | undefined => findBoardCardByTitle(projectId, SET_UP_E2E_CARD_TITLE);

/**
 * AFT-599: "Create a Set up e2e card": a To do card whose brief names the blocked card and the
 * per-run database guidance. Null, or why it failed.
 */
export const createSetUpE2eCard = async (card: Pick<BoardCard, "projectId" | "key" | "title">): Promise<
  { readonly ok: true; readonly key: string; readonly existed?: true } | { readonly ok: false; readonly error: string }
> => {
  // AFT-615: one per project: a reopened drawer or a second blocked card finds the open one.
  const open = openSetUpE2eCard(card.projectId);
  if (open !== undefined) return { ok: true, key: open.key ?? open.title, existed: true };
  const r = await createCard(card.projectId, "todo", SET_UP_E2E_CARD_TITLE, undefined, {
    description: setUpE2eCardBrief(card.key ?? `"${card.title}"`),
  });
  return r.ok ? { ok: true, key: r.card.key ?? r.card.title } : { ok: false, error: r.error };
};

/**
 * AFT-599: "Let unit tests stand in": the project's unit tests (its merge checks) stand in for e2e
 * from now on, strict cards included, and this card goes on to Merge. Null, or why the setting was
 * refused (a failed move shows its own toast).
 */
export const letUnitTestsStandIn = async (card: Pick<BoardCard, "id" | "projectId">): Promise<string | null> => {
  const r = await call((c) => c.SetTestSettings({ projectId: card.projectId, unitTestsStandIn: true }));
  if (!r.ok) return ownerOnlyCopy(r.error) ?? COPY.standInSaveFailed;
  await moveCard(card.id, "merge", 0);
  return null;
};

/** A flaky test's first failure, in one line (the whole message is in the report). */
const firstLine = (message: string): string => message.split("\n").find((l) => l.trim() !== "")?.trim() ?? message;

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

/** The machine the suite ran on: the server this window talks to (a paired host's, or this Mac's). */
const machineName = (): string => remoteHost()?.hostName ?? COPY.thisMac;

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

/** A failure's error under its row: the message (folded), its path:line links, its screenshot. */
function FailureDetail({ cardId, threadId, projectId, failure }: { cardId: string; threadId: string | null; projectId: string; failure: TestFailure }) {
  const [all, setAll] = useState(false);
  const long = messageIsLong(failure.message);
  const refs = threadId === null ? [] : pathLinesIn(failure.message);
  return (
    <div className="flex min-w-0 flex-col gap-2 pb-3 pl-6">
      <pre
        data-testid="drawer-test-message"
        className="max-h-96 overflow-auto rounded-card bg-surface px-3.5 py-3 font-mono text-ui-xs leading-relaxed break-words whitespace-pre-wrap text-text shadow-hairline"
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
              className="min-h-6 w-fit max-w-full rounded-md bg-s3-fill px-2 py-0.5 text-left font-mono text-ui-sm break-all text-text hover:bg-control-hover focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
            >
              {`${r.path}:${r.line}`}
            </button>
          ))}
        </div>
      ) : null}
      {failure.screenshot !== undefined ? <FailureShot cardId={cardId} path={failure.screenshot} name={failure.name} /> : null}
    </div>
  );
}

/** A row's mark, colour and test id by outcome (a pre-existing failure warns: it is not this change's). */
const ROW_VIEW: Readonly<Record<TestResultStatus | "preExisting", { readonly icon: IconName; readonly text: string; readonly testId: string }>> = {
  passed: { icon: "success", text: "text-status-success", testId: "drawer-test-row" },
  failed: { icon: "failed", text: "text-status-danger", testId: "drawer-test-failure" },
  preExisting: { icon: "warning", text: "text-status-warning", testId: "drawer-test-preexisting" },
  flaky: { icon: "refresh", text: "text-status-warning", testId: "drawer-test-flaky-row" },
  // Not `drawer-test-skip`: that is a sandbox skip of the merge check (`drawer-sandbox-skips`).
  skipped: { icon: "skipped", text: "text-text-muted", testId: "drawer-test-skipped-row" },
};

/** One test of a spec file: its mark, title and time; under it what it says when it did not simply pass. */
function TestRow({ card, row }: { card: BoardCard; row: SpecRow }) {
  const kind = row.status === "failed" && row.preExisting ? "preExisting" : row.status;
  const view = ROW_VIEW[kind];
  const note = row.status === "flaky" && row.failure !== undefined ? firstLine(row.failure.message) : row.status === "skipped" ? row.reason : undefined;
  return (
    <li data-testid={view.testId} data-status={kind}>
      <div className="flex min-h-9 items-center gap-2.5 py-1.5">
        <Icon name={view.icon} size="sm" className={cn("shrink-0", view.text)} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span data-testid="drawer-test-name" className="truncate text-ui-base text-text" title={row.title}>
            {row.title}
          </span>
          {note !== undefined ? <span className="text-ui-sm break-words text-text-muted">{note}</span> : null}
        </span>
        {kind === "preExisting" ? (
          <StatusBadge tone="warning" data-testid="drawer-test-preexisting-badge" className="shrink-0">
            {COPY.preExisting}
          </StatusBadge>
        ) : null}
        {row.durationMs !== undefined ? (
          <span className="shrink-0 font-mono text-ui-sm text-text-muted tabular-nums">{formatDuration(row.durationMs)}</span>
        ) : null}
      </div>
      {row.status === "failed" && row.failure !== undefined ? (
        <FailureDetail cardId={card.id} threadId={card.threadId} projectId={card.projectId} failure={row.failure} />
      ) : null}
    </li>
  );
}

/** The rows of one list, unboxed (UI v3): an icon, the name and the time on each line. */
function RowList({ card, rows, testId }: { card: BoardCard; rows: ReadonlyArray<SpecRow>; testId?: string }) {
  return (
    <div data-testid={testId}>
      <ul className="flex flex-col">
        {rows.map((row, i) => (
          <TestRow key={i} card={card} row={row} />
        ))}
      </ul>
    </div>
  );
}

const BAR_FILL: Readonly<Record<BarPart["status"], string>> = {
  passed: "bg-status-success",
  flaky: "bg-status-warning",
  failed: "bg-status-danger",
};

/** Passed against failed as a bar: one segment per test up to `BAR_SEGMENTS_MAX`, else one per outcome. */
function ResultBar({ parts, label }: { parts: ReadonlyArray<BarPart>; label: string }) {
  const total = parts.reduce((n, p) => n + p.count, 0);
  if (total === 0) return null;
  const segments =
    total <= BAR_SEGMENTS_MAX
      ? parts.flatMap((p) => Array.from({ length: p.count }, () => ({ status: p.status, grow: 1 })))
      : parts.map((p) => ({ status: p.status, grow: p.count }));
  return (
    <div role="img" aria-label={label} data-testid="drawer-tests-bar" className="flex gap-0.75">
      {segments.map((s, i) => (
        <span key={i} data-status={s.status} className={cn("h-1.5 rounded-full", BAR_FILL[s.status])} style={{ flexGrow: s.grow, flexBasis: 0 }} />
      ))}
    </div>
  );
}

type Result = "passed" | "failed" | "error";

/**
 * Shown when the card has a kept report, a test error or sandbox skips. `card`: the live card (its
 * badge and last error decide the error line and the set-up action).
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
  /** AFT-599: the key of the Set up e2e card this drawer made (one per drawer). */
  const [setUpCard, setSetUpCard] = useState<{ readonly key: string; readonly existed: boolean } | null>(null);
  const errored = card.badge === "test-error";
  const setUp = errored && lastError === SET_UP_E2E_COPY;
  const missing = useSetUpMissing(card.projectId, setUp);
  const openSetUp = setUp && setUpCard === null ? openSetUpE2eCard(card.projectId) : undefined;
  const setUpShown = setUpCard ?? (openSetUp === undefined ? null : { key: openSetUp.key ?? openSetUp.title, existed: true });
  if (report === null && !errored && sandboxSkips === null) return null;
  const result: Result = errored ? "error" : report !== null && report.failed > 0 ? "failed" : "passed";
  const shown = report !== null && !errored ? report : null;
  const html = report?.reportPath?.endsWith(HTML_REPORT_SUFFIX) === true;
  const act = async (fn: () => Promise<string | null>) => {
    setBusy(true);
    const error = await fn();
    setBusy(false);
    if (error !== null) onError(error);
  };
  const counts = shown === null ? null : passedOfTotal(shown);
  const specs = shown === null ? null : specFiles(shown);
  const hasPreExisting = (shown?.preExisting?.length ?? 0) > 0;
  const named = sandboxSkips?.tests ?? [];
  const quarantine = shown?.quarantine ?? [];
  // The quiet lines under the lists: what the report counted but did not name.
  const omitted = shown === null ? [] : [
    shown.resultsOmitted !== undefined ? { testId: "drawer-test-results-omitted", text: moreTestsText(shown.resultsOmitted) } : null,
    shown.failuresOmitted !== undefined ? { testId: "drawer-test-omitted", text: moreFailingText(shown.failuresOmitted) } : null,
    (shown.preExistingOmitted ?? 0) > 0 ? { testId: "drawer-test-preexisting-omitted", text: moreFailingText(shown.preExistingOmitted ?? 0) } : null,
    (shown.flakyOmitted ?? 0) > 0 ? { testId: "drawer-test-flaky-omitted", text: moreFlakyText(shown.flakyOmitted ?? 0) } : null,
    (shown.skippedOmitted ?? 0) > 0 ? { testId: "drawer-test-skips-omitted", text: moreNotNamedText(shown.skippedOmitted ?? 0) } : null,
  ].filter((o) => o !== null);
  return (
    <section
      data-testid="drawer-tests"
      data-result={result}
      aria-label={result === "error" ? COPY.testError : result === "failed" ? TESTS_FAILED_COPY : TESTS_PASSED_COPY}
      className="flex flex-col gap-6"
    >
      {errored ? (
        <div className="flex flex-col gap-3">
          <StatusBadge tone="danger" className="h-6 w-fit px-2.5 text-ui-sm [&_svg]:size-icon-sm">
            <Icon name="error" size="sm" aria-hidden="true" />
            <span data-testid="drawer-tests-result">{COPY.testError}</span>
          </StatusBadge>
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
          {setUp ? (
            <div data-testid="drawer-set-up-alternatives" className="flex flex-col gap-2">
              <p className="text-ui-sm text-text-muted">{COPY.setUpOr}</p>
              <span className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="drawer-create-set-up-card"
                  disabled={busy || setUpShown !== null}
                  onClick={() =>
                    void act(async () => {
                      const r = await createSetUpE2eCard(card);
                      if (!r.ok) return r.error;
                      setSetUpCard({ key: r.key, existed: r.existed === true });
                      return null;
                    })
                  }
                >
                  {CREATE_SET_UP_E2E_CARD_COPY}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="drawer-unit-tests-stand-in"
                  disabled={busy}
                  onClick={() => void act(() => letUnitTestsStandIn(card))}
                >
                  {LET_UNIT_TESTS_STAND_IN_COPY}
                </Button>
              </span>
              {setUpShown === null ? null : (
                <p data-testid="drawer-set-up-card-created" className="text-ui-sm text-text">
                  {setUpShown.existed ? setUpCardExistsCopy(setUpShown.key) : setUpCardCreatedCopy(setUpShown.key)}
                </p>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
      {shown !== null && counts !== null ? (
        <div data-testid="drawer-tests-summary" className="flex flex-col gap-2.5">
          <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
            <span data-testid="drawer-tests-counts" className="text-ui-moment font-semibold text-text tabular-nums">
              {counts.passed}
              <span className="text-ui-md font-normal text-text-muted">{passedText(counts.total)}</span>
            </span>
            <span
              data-testid="drawer-tests-meta"
              className="ml-auto inline-flex flex-wrap items-center gap-x-1 font-mono text-ui-sm text-text-muted tabular-nums"
            >
              <span>{formatDuration(shown.durationMs)}</span>
              {shown.slot !== undefined ? <span>{`· ${shown.slot === "whole-suite" ? COPY.wholeSuite : COPY.affected}`}</span> : null}
              <span data-testid="drawer-tests-machine">{`· ${machineName()}`}</span>
              {shown.incomplete !== undefined ? <span className="text-status-warning">{`· ${COPY.incomplete}`}</span> : null}
            </span>
          </div>
          <ResultBar parts={barParts(shown)} label={`${counts.passed}${passedText(counts.total)}`} />
          {html ? (
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="drawer-open-report"
              className="w-fit self-end"
              disabled={busy}
              onClick={() => void act(() => openTestReport(card.id))}
            >
              <Icon name="external" size="sm" aria-hidden="true" />
              {COPY.openReport}
            </Button>
          ) : null}
        </div>
      ) : null}
      {hasPreExisting ? (
        <p data-testid="drawer-test-preexisting-group" className="max-w-[72ch] text-ui-sm text-text-muted">
          {COPY.preExistingHint}
        </p>
      ) : null}
      {specs?.files.map((f, i) => (
        <DrawerSection key={`${f.file}:${i}`} title={f.file === "" ? COPY.noSpec : f.file} data-testid="drawer-test-file">
          <RowList card={card} rows={f.rows} />
        </DrawerSection>
      ))}
      {specs !== null && specs.unplaced.length > 0 ? (
        <DrawerSection title={COPY.otherFailures} data-testid="drawer-test-file">
          <RowList
            card={card}
            rows={specs.unplaced.map(({ failure, preExisting }) => ({ title: failure.name, status: "failed", preExisting, failure }))}
          />
        </DrawerSection>
      ) : null}
      {omitted.length > 0 ? (
        <div className="flex flex-col gap-1">
          {omitted.map((o) => (
            <p key={o.testId} data-testid={o.testId} className="text-ui-sm text-text-muted">
              {o.text}
            </p>
          ))}
        </div>
      ) : null}
      {quarantine.length > 0 ? (
        <DrawerSection title={`${COPY.quarantined} ${quarantine.length}`} data-testid="drawer-test-quarantine">
          <p className="max-w-[72ch] text-ui-sm text-text-muted">{COPY.quarantinedHint}</p>
          <ul data-testid="drawer-test-quarantine-list" className="flex flex-col gap-1">
            {quarantine.map((q, i) => (
              <li key={i} data-testid="drawer-test-quarantine-row" className="max-w-[72ch] text-ui-sm break-words text-text-muted">
                <span className="text-text">{q.name}</span>
                {` — ${quarantineReason(q)}`}
              </li>
            ))}
          </ul>
        </DrawerSection>
      ) : null}
      {shown !== null || sandboxSkips !== null ? (
        <div data-testid="drawer-tests-note" className="flex flex-col gap-1.5 text-ui-sm leading-relaxed text-text-muted">
          {sandboxSkips !== null ? (
            <div data-testid="drawer-sandbox-skips" className="flex flex-col gap-1.5">
              <p className="max-w-[72ch]">
                {shown !== null ? `${COPY.ranHere} ` : null}
                {`${sandboxSkipsCopy(sandboxSkips.count)}${named.length > 0 ? ":" : "."}`}
              </p>
              <ul data-testid="drawer-sandbox-skip-list" className="flex flex-col gap-1">
                {named.map((t, i) => (
                  <li key={i} data-testid="drawer-test-skip" className="max-w-[72ch] break-words">
                    <span className="text-text">{t.name}</span>
                    {` — ${t.reason}`}
                  </li>
                ))}
                {sandboxSkips.count > named.length ? <li>{moreNotNamedText(sandboxSkips.count - named.length)}</li> : null}
              </ul>
            </div>
          ) : (
            <p className="max-w-[72ch]">{COPY.ranHere}</p>
          )}
          {shown !== null && !html ? (
            <p data-testid="drawer-report-note" className="max-w-[72ch]">
              {COPY.noHtmlReport}
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
