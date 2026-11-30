import type { ThreadStatus } from "@aftermath/contracts";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/*
 * The run-state lamp: the one 6 px dot language used wherever an agent's state is shown (dock
 * tabs, sidebar thread rows, board cards, the board header). Static: nothing pulses. `idle`
 * draws nothing. Colours come from the tokens in `styles.css`.
 */

export type RunLampState = "running" | "needs-you" | "failed" | "queued" | "idle";

const LAMP_CLASS: Readonly<Record<Exclude<RunLampState, "idle">, string>> = {
  running: "bg-ok",
  "needs-you": "bg-warn",
  failed: "bg-danger",
  // A ring, not a fill: waiting its turn, not doing anything yet.
  queued: "border border-text-muted bg-transparent",
};

export function RunLamp({
  state,
  className,
  ...rest
}: { state: RunLampState } & Omit<ComponentProps<"span">, "children">) {
  if (state === "idle") return null;
  return (
    <span
      data-run-lamp={state}
      className={cn("inline-block size-1.5 shrink-0 rounded-full", LAMP_CLASS[state], className)}
      {...rest}
    />
  );
}

const THREAD_LAMP: Readonly<Record<ThreadStatus, RunLampState>> = {
  idle: "idle",
  running: "running",
  "awaiting-approval": "needs-you",
};

/** A thread's lamp (sidebar rows, dock tabs). */
export const threadLampState = (status: ThreadStatus): RunLampState => THREAD_LAMP[status];
