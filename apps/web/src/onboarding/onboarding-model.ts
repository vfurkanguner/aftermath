import { ONBOARDING_STEPS, type OnboardingPrefs, type OnboardingStep } from "@aftermath/contracts";

/*
 * Desktop onboarding (spec 2026-12-11, "Desktop"): which of its views shows, and how its steps
 * follow each other. Pure: the host component reads the settings, the workspace and the build's
 * sign-in options, and asks here.
 */

/** `open`: the steps; `offer`: the one-time card offering them to an existing user; `hidden`: nothing. */
export type OnboardingView = "hidden" | "open" | "offer";

export interface OnboardingInputs {
  /** The stored progress; `null` until the first settings snapshot. */
  readonly prefs: OnboardingPrefs | null;
  /** Whether the workspace has a project; `null` until the first workspace snapshot. */
  readonly hasProjects: boolean | null;
  /** A paired host's window: the host's own owner sets it up there, never from here. */
  readonly remoteWindow: boolean;
}

/**
 * First launch (nothing stored, no project) opens the steps. An existing user (nothing stored, but
 * projects already there: an upgrade) is offered them once instead, never forced. `open` (shown,
 * not finished) reopens them; `done` shows nothing. Nothing is decided before both snapshots.
 */
export const onboardingView = ({ prefs, hasProjects, remoteWindow }: OnboardingInputs): OnboardingView => {
  if (remoteWindow || prefs === null) return "hidden";
  if (prefs.status === "open") return "open";
  if (prefs.status === "done" || hasProjects === null) return "hidden";
  return hasProjects ? "offer" : "open";
};

/** The steps this build shows: Sign in only when it has an auth Worker (`AFTERMATH_AUTH_URL`). */
export const visibleSteps = (accountSignIn: boolean): ReadonlyArray<OnboardingStep> =>
  ONBOARDING_STEPS.filter((step) => accountSignIn || step !== "sign-in");

/** `step` when it is shown, else the next shown step after it (the last one at worst). */
export const shownStep = (step: OnboardingStep, steps: ReadonlyArray<OnboardingStep>): OnboardingStep => {
  if (steps.includes(step)) return step;
  const at = ONBOARDING_STEPS.indexOf(step);
  return steps.find((s) => ONBOARDING_STEPS.indexOf(s) > at) ?? steps[steps.length - 1]!;
};

/** The step after `step`, or `null` after the last. */
export const nextStep = (step: OnboardingStep, steps: ReadonlyArray<OnboardingStep>): OnboardingStep | null =>
  steps[steps.indexOf(step) + 1] ?? null;

/** The step before `step`, or `null` on the first. */
export const previousStep = (step: OnboardingStep, steps: ReadonlyArray<OnboardingStep>): OnboardingStep | null => {
  const at = steps.indexOf(step);
  return at <= 0 ? null : steps[at - 1]!;
};

/**
 * The progress after leaving `step` forward: `finished` says whether the owner went through it
 * (Continue) or skipped it. Past the last step the setup is done.
 */
export const advance = (prefs: OnboardingPrefs, step: OnboardingStep, steps: ReadonlyArray<OnboardingStep>, finished: boolean): OnboardingPrefs => {
  const next = nextStep(step, steps);
  const done = finished ? ONBOARDING_STEPS.filter((s) => s === step || prefs.finished.includes(s)) : prefs.finished;
  return next === null ? { status: "done", step, finished: done } : { status: "open", step: next, finished: done };
};

/** Shown again from the first step (Settings → "Run setup again", or the offer accepted). */
export const restart = (prefs: OnboardingPrefs | null): OnboardingPrefs => ({ status: "open", step: "welcome", finished: prefs?.finished ?? [] });

/** Skipped whole ("Skip setup"), or the offer dismissed: never shown again unless asked for. */
export const dismiss = (prefs: OnboardingPrefs | null): OnboardingPrefs => ({
  status: "done",
  step: prefs?.step ?? "welcome",
  finished: prefs?.finished ?? [],
});

/** Same progress (the settings snapshot caught up with a local write). */
export const sameProgress = (a: OnboardingPrefs, b: OnboardingPrefs): boolean =>
  a.status === b.status && a.step === b.step && a.finished.length === b.finished.length && a.finished.every((s, i) => s === b.finished[i]);
