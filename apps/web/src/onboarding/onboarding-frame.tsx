import type { OnboardingStep, SignInOptions } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { AftermathMark } from "@/chat/aftermath-mark";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { useSignIn } from "@/settings/sign-in-section";
import { holdFrame } from "./onboarding-store";
import { STEP_COPY } from "./onboarding-steps";

/*
 * The frame onboarding's steps and its summary share (UI v3, OnboardingSlack.dc.html): the whole
 * window under the top bar as one rounded panel, the step list in a 240 px column on its left
 * (the sidebar's tone), the step on the right.
 */

const NO_OPTIONS: SignInOptions = { account: false, ownerExists: false, accountLinked: false, accountConnected: false };
const COPY_FRAME_TITLE = "Set up Aftermath";
const COPY_SIGNED_IN = "Signed in";

/** This build's sign-in options (whether it has an auth Worker), read again as setup moves on. */
export function useSignInOptions(key: string): SignInOptions | null {
  const [options, setOptions] = useState<SignInOptions | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.GetSignInOptions({})).then((r) => {
      if (live) setOptions(r.ok ? r.value : (current) => current ?? NO_OPTIONS);
    });
    return () => {
      live = false;
    };
  }, [key]);
  return options;
}

/** The step list's icon per step; a step behind the current one shows a check in its place. */
const STEP_ICON: Readonly<Record<OnboardingStep, IconName>> = {
  welcome: "tip",
  "sign-in": "account",
  workspace: "organization",
  agents: "agent",
  machines: "computer",
  project: "folder",
  prefs: "theme",
  phone: "phone",
};

type RowState = "past" | "current" | "next";

/** One row of the step list (`.s3-row`): its icon (a check once behind), its label, optional trailing words. */
function StepRow({
  step,
  label,
  trailing,
  state,
  onGo,
  disabled = false,
}: {
  readonly step: OnboardingStep;
  readonly label: string;
  readonly trailing?: string;
  readonly state: RowState;
  readonly onGo?: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled || onGo === undefined}
      data-slot="stepper-step"
      data-step={step}
      data-state={state}
      aria-current={state === "current" ? "step" : undefined}
      onClick={onGo}
      className={cn(
        "flex h-8.5 w-full shrink-0 items-center gap-2.5 rounded-md px-2 text-left text-ui-base outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none",
        state === "current" ? "bg-s3-fill-2 text-text" : state === "past" ? "text-text hover:bg-s3-fill" : "text-text-muted hover:bg-s3-fill",
      )}
    >
      <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center">
        <Icon name={state === "past" ? "done" : STEP_ICON[step]} size="auto" className={cn("size-4", state === "current" ? "text-text" : "text-text-muted")} />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing === undefined ? null : <span className="min-w-0 truncate text-ui-xs text-text-muted tabular-nums">{trailing}</span>}
    </button>
  );
}

/** The left column: the mark and "Set up Aftermath", then Sign in (when this build has it) and the steps. */
export function StepNav({
  steps,
  accountSignIn,
  stateOf,
  onGo,
  disabled = false,
}: {
  /** The steps listed (Welcome and Sign in are not: Sign in heads the list on its own). */
  readonly steps: ReadonlyArray<OnboardingStep>;
  readonly accountSignIn: boolean;
  /** Where each listed step stands; Sign in's comes as `stateOf("sign-in")`. */
  readonly stateOf: (step: OnboardingStep) => RowState;
  /** Goes to a step; absent where the rows only show (the summary). */
  readonly onGo?: (step: OnboardingStep) => void;
  readonly disabled?: boolean;
}) {
  const signIn = useSignIn().state;
  return (
    <nav
      data-testid="onboarding-stepper"
      aria-label="Setup steps"
      className="flex w-60 shrink-0 flex-col gap-0.5 overflow-y-auto border-r border-sidebar-line bg-s3-side px-2.5 py-4 max-sm:hidden"
    >
      <div className="flex h-8 shrink-0 items-center gap-2 px-2 pb-2.5 text-ui-base font-bold text-text">
        <AftermathMark className="w-5" />
        {COPY_FRAME_TITLE}
      </div>
      {accountSignIn ? (
        <StepRow
          step="sign-in"
          label={signIn.signedIn ? COPY_SIGNED_IN : STEP_COPY["sign-in"].label}
          trailing={signIn.signedIn ? (signIn.email ?? undefined) : undefined}
          state={stateOf("sign-in")}
          {...(onGo === undefined ? {} : { onGo: () => onGo("sign-in") })}
          disabled={disabled}
        />
      ) : null}
      {steps.map((s) => (
        <StepRow key={s} step={s} label={STEP_COPY[s].label} state={stateOf(s)} {...(onGo === undefined ? {} : { onGo: () => onGo(s) })} disabled={disabled} />
      ))}
    </nav>
  );
}

/**
 * The window-sized panel (a dialog: Escape and focus stay in it), 8 px in from the window's sides
 * and bottom and under the 32 px top bar, as the app's own panel sits.
 */
export function OnboardingFrame({
  testId,
  step,
  onClose,
  children,
}: {
  readonly testId: string;
  readonly step?: string;
  /** Escape or a click outside. */
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  useEffect(() => holdFrame(), []);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-testid={testId}
        data-step={step}
        showCloseButton={false}
        // Focus goes to the panel itself, not its first button (a step row would wear its ring).
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
        className="top-8 right-2 bottom-2 left-2 flex w-auto max-w-none translate-x-0 translate-y-0 flex-row gap-0 overflow-hidden rounded-panel! border-sidebar-line bg-bg p-0 sm:max-w-none"
      >
        {children}
      </DialogContent>
    </Dialog>
  );
}
