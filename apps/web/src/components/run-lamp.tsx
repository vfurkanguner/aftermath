import type { ThreadStatus } from "@aftermath/contracts";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

/*
 * The run-state lamp: the one 6 px dot language used wherever an agent's state is shown (dock
 * tabs, sidebar thread rows, board cards, the board header). Static: nothing pulses. `idle`
 * draws nothing. Colours come from the tokens in `styles.css`.
 *
 * Never colour alone: every lamp is an image named for its state (`aria-label`, and `title` for
 * a hover tooltip), and the states differ in shape too: running is a plain dot, needs-you a dot
 * with a 1 px halo, queued a hollow ring. A caller whose own text already says the state passes
 * `aria-hidden`; a caller with a more specific wording passes `label` (or its own `aria-label`).
 */

export type RunLampState = "running" | "needs-you" | "failed" | "queued" | "idle";
type LitState = Exclude<RunLampState, "idle">;

const LAMP_CLASS: Readonly<Record<LitState, string>> = {
  running: "bg-ok",
  // A halo around the fill: needs-you reads apart from running without its hue.
  "needs-you": "bg-warn outline outline-offset-1 outline-warn",
  failed: "bg-danger",
  // A ring, not a fill: waiting its turn, not doing anything yet.
  queued: "border border-text-muted bg-transparent",
};

/** The lamp's accessible name (and tooltip) per state. */
export const RUN_LAMP_LABEL: Readonly<Record<LitState, string>> = {
  running: "Running",
  "needs-you": "Needs you",
  failed: "Failed",
  queued: "Queued",
};

export function RunLamp({
  state,
  label,
  className,
  ...rest
}: {
  state: RunLampState;
  /** Overrides the state's default name (`RUN_LAMP_LABEL`). */
  label?: string;
} & Omit<ComponentProps<"span">, "children">) {
  if (state === "idle") return null;
  const name = label ?? RUN_LAMP_LABEL[state];
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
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
