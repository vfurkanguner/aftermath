import type { BoardWorkflowStatus, EcosystemKind } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StatusDot, type StatusTone } from "@/components/ui/status";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";

const ECOSYSTEM_LABEL: Readonly<Record<EcosystemKind, string>> = {
  js: "JS/TS",
  python: "Python",
  go: "Go",
  rust: "Rust",
  swift: "Swift",
  jvm: "JVM",
  generic: "Generic",
};

const WAKE_PREVIEW_MAX = 4;

export const shouldShowWorkflowChip = (status: BoardWorkflowStatus | null): boolean =>
  status !== null &&
  (status.hasWorkflowFile ||
    status.configError !== null ||
    status.ecosystems.length > 0 ||
    status.activeStacks > 0 ||
    status.activeSlots > 0 ||
    status.idleSlots > 0);

const chipTone = (status: BoardWorkflowStatus): StatusTone => {
  if (status.configError !== null) return "danger";
  if (status.activeSlots > 0 || status.activeStacks > 0) return "running";
  if (status.hasWorkflowFile || status.checksCount > 0) return "success";
  return "neutral";
};

/** Pure presentational toolbar chip + popover for Board Workflow v2.1 status. */
export function WorkflowChipView({
  status,
  onOpenChange,
}: {
  readonly status: BoardWorkflowStatus;
  readonly onOpenChange?: (open: boolean) => void;
}) {
  if (!shouldShowWorkflowChip(status)) return null;
  const tone = chipTone(status);
  const totalSlots = status.activeSlots + status.idleSlots;
  const hasError = status.configError !== null;
  const notices = status.recentWakeNotices.slice(-WAKE_PREVIEW_MAX).reverse();
  const ecoText = status.ecosystems.map((e) => ECOSYSTEM_LABEL[e]).join(", ");

  return (
    <Popover onOpenChange={onOpenChange}>
      <PopoverTrigger
        data-testid="board-workflow-chip"
        data-config-error={hasError ? "true" : undefined}
        className={cn(
          "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border border-sidebar-line px-2.5 text-ui-sm text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 data-[state=open]:bg-surface-2 data-[state=open]:text-text",
          hasError && "border-status-danger text-status-danger",
        )}
      >
        <Icon name="auto" size="sm" aria-hidden="true" />
        <span className="@max-7xl:sr-only">{hasError ? "Workflow error" : "Workflow"}</span>
        {!hasError && status.activeStacks > 0 ? (
          <span data-testid="board-workflow-stacks" className="tabular-nums">
            {`· ${status.activeStacks}`}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="end" data-testid="board-workflow-popover" aria-label="Board workflow" className="flex w-72 flex-col gap-2.5 p-3">
        <div className="flex items-center gap-2 text-ui-sm font-medium text-text">
          <StatusDot tone={tone} />
          <span className="min-w-0 truncate">
            {hasError
              ? "Workflow config invalid"
              : status.hasWorkflowFile
                ? "aftermath.workflow.json"
                : "Auto-detected workflow"}
          </span>
        </div>

        {status.configError !== null ? (
          <p data-testid="board-workflow-config-error" role="alert" className="rounded-md bg-s3-fill px-2 py-1.5 font-mono text-ui-xs text-status-danger">
            {status.configError}
          </p>
        ) : null}

        <dl className="flex flex-col gap-1 text-ui-xs">
          {ecoText !== "" ? (
            <div className="flex items-center justify-between gap-2">
              <dt className="text-text-muted">Toolchain</dt>
              <dd data-testid="board-workflow-ecosystems" className="font-mono text-text">
                {ecoText}
              </dd>
            </div>
          ) : null}
          <div className="flex items-center justify-between gap-2">
            <dt className="text-text-muted">Checks</dt>
            <dd data-testid="board-workflow-checks" className="font-mono text-text tabular-nums">
              {status.checksCount}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-text-muted">Warm slots</dt>
            <dd data-testid="board-workflow-slots" className="font-mono text-text tabular-nums">
              {totalSlots === 0 ? "None" : `${status.activeSlots} busy · ${status.idleSlots} idle`}
            </dd>
          </div>
          <div className="flex items-center justify-between gap-2">
            <dt className="text-text-muted">Stacked cards</dt>
            <dd data-testid="board-workflow-stacks-count" className="font-mono text-text tabular-nums">
              {status.activeStacks}
            </dd>
          </div>
        </dl>

        {notices.length > 0 ? (
          <div className="flex flex-col gap-1 border-t border-sidebar-line pt-2">
            <span className="text-ui-xs font-medium text-text-muted">Recent notices</span>
            <ul data-testid="board-workflow-notices" className="flex flex-col gap-1">
              {notices.map((n) => (
                <li key={`${n.cardId ?? n.goalId ?? "board"}-${n.at}`} className="truncate text-ui-xs text-text" title={n.summary}>
                  {n.summary}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

/**
 * Toolbar chip for Board Workflow v2.1 status (ecosystems, warm slots, stacks, config errors, wake notices).
 * Refreshes on mount, project change, and whenever the user opens its popover.
 */
export function WorkflowChip({ projectId }: { readonly projectId: string }) {
  const [status, setStatus] = useState<BoardWorkflowStatus | null>(null);
  const refresh = useCallback(() => {
    void call((c) => c.GetBoardWorkflow({ projectId })).then((res) => {
      if (res.ok) setStatus(res.value);
    });
  }, [projectId]);

  useEffect(() => {
    let active = true;
    void call((c) => c.GetBoardWorkflow({ projectId })).then((res) => {
      if (active && res.ok) setStatus(res.value);
    });
    return () => {
      active = false;
    };
  }, [projectId]);

  if (status === null || !shouldShowWorkflowChip(status)) return null;
  return <WorkflowChipView status={status} onOpenChange={(open) => open && refresh()} />;
}
