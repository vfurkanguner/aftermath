import type { ThreadStatus } from "@aftermath/contracts";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";
import { Icon, type IconName, type IconTone } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";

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

/**
 * UI 10: the same states as icons, tinted by their status colour, where a row has room for a
 * glyph (the sidebar's chats). Each state differs in shape, never in colour alone, and carries
 * the lamp's name and `data-run-lamp`. `idle` shows `idleIcon` (muted) when given, else nothing;
 * `done` is a muted check (a card chat whose card is Done).
 */
const RUN_ICON: Readonly<Record<LitState | "done", { readonly name: IconName; readonly tone: string; readonly weight: IconTone }>> = {
  running: { name: "running", tone: "text-status-running", weight: "regular" },
  "needs-you": { name: "warning", tone: "text-status-waiting", weight: "fill" },
  failed: { name: "failed", tone: "text-status-danger", weight: "fill" },
  queued: { name: "queue", tone: "text-text-muted", weight: "regular" },
  done: { name: "done", tone: "text-text-muted", weight: "regular" },
};

export function RunIcon({
  state,
  label,
  idleIcon,
  className,
  ...rest
}: {
  state: RunLampState | "done";
  label?: string;
  idleIcon?: IconName;
} & Omit<ComponentProps<"span">, "children">) {
  if (state === "idle") {
    if (idleIcon === undefined) return null;
    return (
      <span aria-hidden="true" data-run-icon="idle" className={cn("inline-flex shrink-0 text-text-muted", className)} {...rest}>
        <Icon name={idleIcon} size="sm" />
      </span>
    );
  }
  const look = RUN_ICON[state];
  const name = label ?? (state === "done" ? "Done" : RUN_LAMP_LABEL[state]);
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      data-run-lamp={state === "done" ? undefined : state}
      data-run-icon={state}
      className={cn("inline-flex shrink-0", look.tone, className)}
      {...rest}
    >
      {state === "running" ? (
        <Spinner aria-hidden="true" role={undefined} aria-label={undefined} className="size-3.5" />
      ) : (
        <Icon name={look.name} size="sm" weight={look.weight} />
      )}
    </span>
  );
}

/**
 * UI v2's status glyphs (`.st` in the design): one 12 px monochrome set where the
 * shape carries the meaning. Running is a ring spinner in the signal colour (it turns only when
 * motion is allowed); needs-you a filled dot inside a faint ring, failed a ringed cross, both in
 * the text colour; idle a small hollow ring, muted (a terminal whose shell exited); scheduled a
 * clock face, muted (a run that waits for its time).
 */
export type StatusGlyphState = "running" | "needs-you" | "failed" | "idle" | "scheduled";

const GLYPH_TONE: Readonly<Record<StatusGlyphState, string>> = {
  running: "text-status-running",
  "needs-you": "text-text",
  failed: "text-text",
  idle: "text-text-muted",
  scheduled: "text-text-muted",
};

const GLYPH_LABEL: Readonly<Record<StatusGlyphState, string>> = {
  running: "Running",
  "needs-you": "Needs you",
  failed: "Failed",
  idle: "Idle",
  scheduled: "Scheduled",
};

const glyphPaths = (state: StatusGlyphState) => {
  switch (state) {
    case "running":
      return (
        <>
          <circle cx="4" cy="4" r="2" fill="currentColor" stroke="none" />
          <circle cx="10" cy="4" r="2" fill="currentColor" stroke="none" />
          <circle cx="10" cy="10" r="2" fill="currentColor" stroke="none" />
          <circle cx="4" cy="10" r="2" fill="currentColor" stroke="none" />
        </>
      );
    case "needs-you":
      return (
        <>
          <circle cx="7" cy="7" r="5.5" strokeWidth="1" strokeOpacity=".35" />
          <circle cx="7" cy="7" r="3" fill="currentColor" stroke="none" />
        </>
      );
    case "failed":
      return (
        <>
          <circle cx="7" cy="7" r="5.25" strokeWidth="1.5" />
          <path d="M5.25 5.25l3.5 3.5M8.75 5.25l-3.5 3.5" strokeWidth="1.4" />
        </>
      );
    case "idle":
      return <circle cx="7" cy="7" r="3.25" strokeWidth="1.25" />;
    case "scheduled":
      return (
        <>
          <circle cx="7" cy="7" r="5.25" strokeWidth="1.25" />
          <path d="M7 4.5V7l1.75 1" strokeWidth="1.25" />
        </>
      );
  }
};

export function StatusGlyph({
  state,
  label,
  className,
  ...rest
}: {
  state: StatusGlyphState;
  /** Overrides the state's default name. */
  label?: string;
} & Omit<ComponentProps<"span">, "children">) {
  const name = label ?? GLYPH_LABEL[state];
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      data-run-lamp={state === "idle" || state === "scheduled" ? undefined : state}
      data-status-glyph={state}
      className={cn("inline-flex size-3 shrink-0", GLYPH_TONE[state], className)}
      {...rest}
    >
      <svg
        viewBox="0 0 14 14"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={cn("size-full", state === "running" && "am-dot-grid")}
        aria-hidden="true"
      >
        {glyphPaths(state)}
      </svg>
    </span>
  );
}

const THREAD_LAMP:Readonly<Record<ThreadStatus, RunLampState>> = {
  idle: "idle",
  running: "running",
  "awaiting-approval": "needs-you",
};

/** A thread's lamp (sidebar rows, dock tabs). */
export const threadLampState = (status: ThreadStatus): RunLampState => THREAD_LAMP[status];
