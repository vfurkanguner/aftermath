import * as React from "react";
import { cn } from "@/lib/utils";
import { HUE_TEXT, HUE_TINT, type Hue } from "./hue";
import { Icon, type IconName } from "./icon";

/*
 * A step's mark (UI 15): what kind of step a line is, by icon, and how it went, by colour. The card
 * drawer's activity timeline and a turn's tool calls draw the same marks, so a colour means the same
 * thing everywhere in the app:
 *
 * | tone      | hue    | meaning                                                         |
 * | --------- | ------ | --------------------------------------------------------------- |
 * | `neutral` | (grey) | a fact with no judgement: created, moved, edited                |
 * | `running` | violet | work started or still going                                     |
 * | `success` | green  | it went well: review approved, tests passed, merged             |
 * | `warning` | amber  | it needs a look: changes requested, harness or attention        |
 * | `danger`  | red    | it failed: tests failed, a check or a tool call failed          |
 * | `info`    | blue   | the steward or the pipeline did it on its own (automatic)       |
 * | `accent`  | pink   | the owner did it                                                |
 *
 * The status tones are `status.tsx`'s (aliases of the palette); `accent` is the one step tone of
 * its own, a hue no status uses, so an owner's action never reads as a verdict. The colour is
 * never the only signal: the icon and the line's words say the same.
 */

export const STEP_TONES = ["neutral", "running", "success", "warning", "danger", "info", "accent"] as const;
export type StepTone = (typeof STEP_TONES)[number];

/** Each tone's hue (`neutral` has none: the quiet surface). */
export const STEP_TONE_HUE: Readonly<Record<Exclude<StepTone, "neutral">, Hue>> = {
  running: "violet",
  success: "green",
  warning: "amber",
  danger: "red",
  info: "blue",
  accent: "pink",
};

/** The words a tone stands for, read by screen readers beside the line (never colour alone). */
export const STEP_TONE_LABEL: Readonly<Record<StepTone, string>> = {
  neutral: "Update",
  running: "Running",
  success: "Succeeded",
  warning: "Needs a look",
  danger: "Failed",
  info: "Automatic",
  accent: "By the owner",
};

/** Tile sizes: 20 px (a tool call's line), 28 px (a timeline step), both holding a 14 px icon. */
const TILE = { xs: "size-5 rounded-md", sm: "size-7 rounded-full" } as const;
export type StepMarkSize = keyof typeof TILE;

const toneClasses = (tone: StepTone): string =>
  tone === "neutral" ? "border border-border bg-surface-2 text-text-muted" : cn(HUE_TINT[STEP_TONE_HUE[tone]], HUE_TEXT[STEP_TONE_HUE[tone]]);

/**
 * An icon on its tone's tile. `pulse` rings it softly while the step runs (nothing under Reduce
 * Motion: `styles.css` only animates `animate-step-pulse` when motion is allowed). Decorative unless
 * `label` is given; the line beside it says the same in words.
 */
function StepMark({
  name,
  tone,
  size = "sm",
  pulse = false,
  label,
  className,
  ...props
}: Omit<React.ComponentProps<"span">, "children"> & {
  readonly name: IconName;
  readonly tone: StepTone;
  readonly size?: StepMarkSize;
  readonly pulse?: boolean;
  readonly label?: string;
}) {
  return (
    <span
      data-slot="step-mark"
      data-tone={tone}
      data-pulse={pulse ? "" : undefined}
      role={label === undefined ? undefined : "img"}
      aria-label={label}
      aria-hidden={label === undefined ? true : undefined}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center",
        TILE[size],
        toneClasses(tone),
        pulse && "animate-step-pulse",
        className,
      )}
      {...props}
    >
      <Icon name={name} size="sm" />
    </span>
  );
}

const DOT_TONE: Readonly<Record<StepTone, string>> = {
  neutral: "text-text-muted",
  running: HUE_TEXT.violet,
  success: HUE_TEXT.green,
  warning: HUE_TEXT.amber,
  danger: HUE_TEXT.red,
  info: HUE_TEXT.blue,
  accent: HUE_TEXT.pink,
};

/**
 * A step as a dot on a timeline's rail (UI v2 `CardDrawer` Activity): 10 px in its tone's colour
 * with a soft halo of the same. The same tones as `StepMark`; the line beside it says the same in
 * words. Its `color` is the tone's, so a test can read it like a mark's icon.
 */
function StepDot({ tone, className, ...props }: Omit<React.ComponentProps<"span">, "children"> & { readonly tone: StepTone }) {
  return (
    <span
      data-slot="step-dot"
      data-tone={tone}
      aria-hidden="true"
      className={cn("inline-block size-2.5 shrink-0 rounded-full bg-current ring-3 ring-current/22", DOT_TONE[tone], className)}
      {...props}
    />
  );
}

export { StepDot, StepMark };
