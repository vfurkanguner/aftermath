import type { DryRunStep } from "@aftermath/contracts";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/*
 * UI v3 P8a: the board setup's dry run, step by step (`DryRunBoardSetup`): each step's state as it
 * streams in, a failure's output under its step, and the verdict once it is done.
 */

export type DryRunView =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly steps: ReadonlyArray<DryRunStep> }
  | { readonly kind: "done"; readonly steps: ReadonlyArray<DryRunStep>; readonly ok: boolean }
  | { readonly kind: "error"; readonly steps: ReadonlyArray<DryRunStep>; readonly message: string };

export const DRY_RUN_COPY = {
  hint: "A dry run sets up one worktree and runs the checks, about 2 min",
  run: "Dry run",
  stop: "Stop",
  title: "Dry run",
  running: "Running…",
  passed: "Everything passed. The worktree was removed.",
  failed: "Something failed. Fix it, then run it again.",
  stopped: "Stopped.",
} as const;

const seconds = (ms: number | undefined): string => (ms === undefined ? "" : ms < 1000 ? "<1 s" : `${Math.round(ms / 1000)} s`);

/** The verdict line under the steps. */
export const dryRunVerdict = (view: DryRunView): string | null => {
  if (view.kind === "running") return DRY_RUN_COPY.running;
  if (view.kind === "done") return view.ok ? DRY_RUN_COPY.passed : DRY_RUN_COPY.failed;
  if (view.kind === "error") return view.message;
  return null;
};

function StateMark({ state }: { state: DryRunStep["state"] }) {
  if (state === "running") return <Spinner className="size-3.5" />;
  if (state === "passed") return <Icon name="check" size="sm" className="text-ok" />;
  if (state === "failed") return <Icon name="close" size="sm" className="text-danger-text" />;
  return <Icon name="minus" size="sm" className="text-text-muted" />;
}

export function DryRunPanel({ view }: { view: DryRunView }) {
  if (view.kind === "idle") return null;
  const verdict = dryRunVerdict(view);
  return (
    <section
      data-testid="board-setup-dry-run"
      data-state={view.kind === "done" ? (view.ok ? "passed" : "failed") : view.kind}
      aria-label={DRY_RUN_COPY.title}
      className="flex flex-col gap-1 rounded-card bg-surface p-3 ring-1 ring-sidebar-line ring-inset"
    >
      <ol className="flex flex-col gap-1">
        {view.steps.map((s) => (
          <li key={s.index} data-testid="dry-run-step" data-kind={s.kind} data-state={s.state} className="flex flex-col gap-1">
            <span className="flex items-center gap-2 text-ui-base">
              <span className="flex size-4 items-center justify-center">
                <StateMark state={s.state} />
              </span>
              <span className={cn("min-w-0 flex-1 truncate", s.state === "skipped" ? "text-text-muted" : "text-text")}>{s.label}</span>
              <span className="text-ui-sm text-text-muted tabular-nums">{seconds(s.durationMs)}</span>
            </span>
            {s.detail === undefined ? null : (
              <pre
                data-testid="dry-run-step-detail"
                className={cn(
                  "ml-6 max-h-40 overflow-auto rounded-md px-2 py-1.5 font-mono text-ui-xs whitespace-pre-wrap",
                  s.state === "failed" ? "bg-s3-fill text-text" : "text-text-muted",
                )}
              >
                {s.detail}
              </pre>
            )}
          </li>
        ))}
      </ol>
      {verdict === null ? null : (
        <p data-testid="dry-run-verdict" role="status" className="pt-1 text-ui-sm text-text-muted">
          {verdict}
        </p>
      )}
    </section>
  );
}
