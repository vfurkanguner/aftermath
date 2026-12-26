import type { ReactNode } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Progress } from "@/components/ui/progress";
import { cn } from "@/lib/utils";
import type { NightThread } from "./night";

/** The night's threads in a box, one under the other. */
export const NightList = ({ children, className }: { readonly children: ReactNode; readonly className?: string }) => (
  <ul className={cn("flex max-h-[50vh] flex-col divide-y divide-sidebar-line overflow-y-auto rounded-card border border-sidebar-line", className)}>{children}</ul>
);

/** One thread: its agent, its title over a line, and what is on the right. */
export function NightRow({
  thread,
  line,
  percent = null,
  quiet = false,
  needs = false,
  state,
  children,
}: {
  readonly thread: Pick<NightThread, "threadId" | "title" | "agent">;
  readonly line: string;
  readonly percent?: number | null;
  readonly quiet?: boolean;
  readonly needs?: boolean;
  readonly state: string;
  readonly children?: ReactNode;
}) {
  return (
    <li data-testid="night-row" data-thread-id={thread.threadId} data-state={state} className={cn("flex min-h-14 items-center gap-3 px-4 py-2.5 text-ui-base", needs && "bg-status-waiting/10")}>
      <span aria-hidden="true" className={cn("flex size-7.5 shrink-0 items-center justify-center rounded-md bg-s3-fill", quiet && "opacity-50")}>
        <AgentLogoMark agent={thread.agent} size="md" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span title={thread.title} className={cn("truncate font-semibold text-text", quiet && "opacity-50")}>
          {thread.title}
        </span>
        <span title={line} className="truncate text-ui-sm text-text-muted">
          {line}
        </span>
        {percent === null ? null : <Progress value={percent} tone="neutral" aria-label={thread.title} className="mt-1.5 h-0.75" />}
      </span>
      {percent === null ? children : <span className="shrink-0 text-ui-sm text-text-muted tabular-nums">{percent}%</span>}
    </li>
  );
}
