import type { CardWorkflowView, CiStepComparison } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { SwapIcon } from "@/components/ui/swap-icon";
import { cn } from "@/lib/utils";
import { DetailRow } from "./detail-row";

const COPY = {
  stackedOn: "Stacked on",
  attestations: "Attestations",
  timing: "CI timing",
  repro: "Local repro",
  copyCommand: "Copy command",
  copied: "Copied",
  slower: "slower",
  hostLoad: "host load",
} as const;

const ATTESTATION_PREVIEW_MAX = 4;
const TIMING_PREVIEW_MAX = 4;

export const formatDurationMs = (ms: number): string => {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 1 : 0)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
};

const timingBadge = (step: CiStepComparison): { readonly text: string; readonly className: string } | null => {
  const pct = step.wallDeltaPct !== null ? `${step.wallDeltaPct > 0 ? "+" : ""}${Math.round(step.wallDeltaPct)}%` : null;
  if (step.diagnosis === "code-regression") {
    return { text: pct !== null ? `${pct} ${COPY.slower}` : COPY.slower, className: "text-status-danger" };
  }
  if (step.diagnosis === "host-throttled") {
    return { text: pct !== null ? `${pct} ${COPY.hostLoad}` : COPY.hostLoad, className: "text-status-warning" };
  }
  if (pct !== null && Math.abs(step.wallDeltaPct ?? 0) >= 15) {
    return { text: pct, className: "text-text-muted" };
  }
  return null;
};

export const hasWorkflowContent = (view: CardWorkflowView | null): boolean =>
  view !== null &&
  (view.stackedOn !== null || view.attestations.length > 0 || view.timing.length > 0 || view.reproCommands.length > 0);

function ReproCommandRow({
  label,
  tier,
  command,
}: {
  readonly label: string;
  readonly tier: string;
  readonly command: string;
}) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const onCopy = () => {
    if (typeof navigator === "undefined" || navigator.clipboard === undefined) return;
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(true);
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div data-testid="drawer-workflow-repro-item" className="flex w-full min-w-0 items-center justify-between gap-2">
      <span title={command} className="min-w-0 truncate text-ui-sm text-text">
        <span>{label}</span>
        <span className="ml-1.5 font-mono text-ui-xs text-text-muted">{tier}</span>
      </span>
      <button
        type="button"
        data-testid="drawer-workflow-repro-copy"
        aria-label={`${COPY.copyCommand}: ${label}`}
        title={command}
        onClick={onCopy}
        className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-ui-xs text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <SwapIcon name={copied ? "check" : "copy"} size="sm" aria-hidden="true" />
        <span>{copied ? COPY.copied : "Copy"}</span>
      </button>
    </div>
  );
}

/** Pure presentational rows for Board Workflow v2.1 card metadata (stack, attestations, timing, repro). */
export function CardWorkflowDetails({
  view,
  parentTitle,
}: {
  readonly view: CardWorkflowView;
  readonly parentTitle?: string;
}) {
  if (!hasWorkflowContent(view)) return null;
  const passedCount = view.attestations.filter((a) => a.status === "passed").length;
  const failedCount = view.attestations.filter((a) => a.status === "failed").length;
  const shownAttestations = view.attestations.slice(0, ATTESTATION_PREVIEW_MAX);
  const moreAttestations = view.attestations.length - shownAttestations.length;
  const shownTiming = view.timing.slice(-TIMING_PREVIEW_MAX);

  return (
    <>
      {view.stackedOn !== null ? (
        <DetailRow label={COPY.stackedOn} data-testid="drawer-meta-stack">
          <span data-testid="drawer-workflow-stack" className="inline-flex min-w-0 items-center gap-1.5">
            <Icon name="worktree" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
            <span className="min-w-0 truncate">{parentTitle ?? view.stackedOn.parentCardId}</span>
            {view.stackedOn.parentSyncedSha !== "" ? (
              <span title={view.stackedOn.parentSyncedSha} className="shrink-0 font-mono text-ui-xs text-text-muted">
                {view.stackedOn.parentSyncedSha.slice(0, 7)}
              </span>
            ) : null}
          </span>
        </DetailRow>
      ) : null}

      {view.attestations.length > 0 ? (
        <DetailRow label={COPY.attestations} data-testid="drawer-meta-attestations">
          <div className="flex w-full min-w-0 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2 text-ui-sm">
              {passedCount > 0 ? (
                <span data-testid="drawer-attestations-passed" className="text-status-success tabular-nums">
                  {`${passedCount} passed`}
                </span>
              ) : null}
              {failedCount > 0 ? (
                <span data-testid="drawer-attestations-failed" className="text-status-danger tabular-nums">
                  {`${failedCount} failed`}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {shownAttestations.map((a) => (
                <span
                  key={`${a.checkId}-${a.createdAt}`}
                  title={`${a.checkId} (${a.status}, ${formatDurationMs(a.durationMs)})`}
                  className={cn(
                    "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-s3-fill px-1.5 py-0.5 font-mono text-ui-xs",
                    a.status === "passed" ? "text-text" : "text-status-danger",
                  )}
                >
                  <span className="truncate">{a.checkId}</span>
                  <span className="shrink-0 text-text-muted tabular-nums">{formatDurationMs(a.durationMs)}</span>
                </span>
              ))}
              {moreAttestations > 0 ? (
                <span className="text-ui-xs text-text-muted tabular-nums">{`+${moreAttestations}`}</span>
              ) : null}
            </div>
          </div>
        </DetailRow>
      ) : null}

      {shownTiming.length > 0 ? (
        <DetailRow label={COPY.timing} data-testid="drawer-meta-timing">
          <ul className="flex w-full min-w-0 flex-col gap-1">
            {shownTiming.map((step) => {
              const badge = timingBadge(step);
              return (
                <li
                  key={`${step.stepName}-${step.wallMs}`}
                  data-testid="drawer-workflow-timing-item"
                  data-verdict={step.diagnosis}
                  className="flex min-w-0 items-center justify-between gap-2 text-ui-sm"
                >
                  <span className="min-w-0 truncate font-mono text-ui-xs text-text">{step.stepName}</span>
                  <span className="flex shrink-0 items-center gap-1.5 font-mono text-ui-xs tabular-nums">
                    <span className="text-text-muted">{formatDurationMs(step.wallMs)}</span>
                    {badge !== null ? <span className={badge.className}>{badge.text}</span> : null}
                  </span>
                </li>
              );
            })}
          </ul>
        </DetailRow>
      ) : null}

      {view.reproCommands.length > 0 ? (
        <DetailRow label={COPY.repro} data-testid="drawer-meta-repro">
          <div className="flex w-full min-w-0 flex-col gap-1">
            {view.reproCommands.map((item) => (
              <ReproCommandRow key={`${item.tier}-${item.label}`} label={item.label} tier={item.tier} command={item.command} />
            ))}
          </div>
        </DetailRow>
      ) : null}
    </>
  );
}
