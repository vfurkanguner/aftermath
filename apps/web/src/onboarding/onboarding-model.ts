import {
  type AccountStatus,
  type DetectableAgent,
  ONBOARDING_STEPS,
  type OnboardingPrefs,
  type OnboardingStep,
  type OnboardingWorkspaceChoice,
} from "@aftermath/contracts";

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
  /**
   * This window is showing the one-time offer: it was stored `done` as it first showed (so it is
   * offered once, ignored or not), and stays up here until Start or Not now.
   */
  readonly offering?: boolean;
}

/**
 * First launch (nothing stored, no project) opens the steps. An existing user (nothing stored, but
 * projects already there: an upgrade) is offered them once instead, never forced. `open` (shown,
 * not finished) reopens them; `done` shows nothing, except the offer this window is showing.
 * Nothing is decided before both snapshots.
 */
export const onboardingView = ({ prefs, hasProjects, remoteWindow, offering = false }: OnboardingInputs): OnboardingView => {
  if (remoteWindow || prefs === null) return "hidden";
  if (prefs.status === "open") return "open";
  if (offering) return "offer";
  if (prefs.status === "done" || hasProjects === null) return "hidden";
  return hasProjects ? "offer" : "open";
};

/*
 * Workspace step (UI v2): join the organization that uses the owner's email domain, stay on your
 * own ("Just me": boards stay local, in Personal), or create one.
 */

/** Email providers anyone can sign up with: their domain never names an organization. */
const PUBLIC_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  "gmail.com",
  "googlemail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "gmx.com",
  "gmx.net",
  "yandex.com",
  "hey.com",
  "fastmail.com",
]);

/** The domain an organization could be matched by: a signed-in work email's, never a public provider's. */
export const workEmailDomain = (email: string | null | undefined): string | null => {
  const at = email?.lastIndexOf("@") ?? -1;
  if (email == null || at < 1 || at === email.length - 1) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain.includes(".") && !PUBLIC_EMAIL_DOMAINS.has(domain) ? domain : null;
};

/** An organization that uses the owner's email domain. */
export interface OrgMatch {
  readonly name: string;
  readonly domain: string;
}

/** The choice shown as picked: the stored one, else Join when an organization matches, else Just me. */
export const pickedWorkspace = (stored: OnboardingWorkspaceChoice | undefined, match: OrgMatch | null): OnboardingWorkspaceChoice => {
  if (stored === "join" && match === null) return "personal";
  return stored ?? (match === null ? "personal" : "join");
};

/*
 * Agents step (UI v2): the agents found on this Mac, each one's state, and the default agent.
 * Only Claude Code runs in Aftermath today, so it is the only one that can be the default.
 */

/** Agents Aftermath can run (and so make the default). */
export const RUNNABLE_AGENTS: ReadonlySet<DetectableAgent> = new Set(["claude"]);

/**
 * `ready`: installed and logged in. `needs-login`: runnable, but no account is logged in.
 * `missing`: runnable, not installed. `found`: installed, not runnable in Aftermath yet.
 * `absent`: neither. `checking`: the first look has not answered.
 */
export type AgentState = "checking" | "ready" | "needs-login" | "missing" | "found" | "absent";

export const agentState = (agent: DetectableAgent, found: boolean | null, accountStatuses: ReadonlyArray<AccountStatus> | null): AgentState => {
  if (!RUNNABLE_AGENTS.has(agent)) return found === null ? "checking" : found ? "found" : "absent";
  // A logged-in account proves the CLI is there, whatever the PATH says.
  if (accountStatuses?.includes("ok") === true) return "ready";
  if (found === null || accountStatuses === null) return "checking";
  return found ? "needs-login" : "missing";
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
  const kept = prefs.workspace === undefined ? {} : { workspace: prefs.workspace };
  return next === null ? { status: "done", step, finished: done, ...kept } : { status: "open", step: next, finished: done, ...kept };
};

/** The stored workspace choice, carried over (absent stays absent). */
const workspaceOf = (prefs: OnboardingPrefs | null) => (prefs?.workspace === undefined ? {} : { workspace: prefs.workspace });

/** Shown again from the first step (Settings → "Run setup again", or the offer accepted). */
export const restart = (prefs: OnboardingPrefs | null): OnboardingPrefs => ({ status: "open", step: "welcome", finished: prefs?.finished ?? [], ...workspaceOf(prefs) });

/** Skipped whole ("Skip setup"), or the offer shown or dismissed: never shown again unless asked for. */
export const dismiss = (prefs: OnboardingPrefs | null): OnboardingPrefs => ({
  status: "done",
  step: prefs?.step ?? "welcome",
  finished: prefs?.finished ?? [],
  ...workspaceOf(prefs),
});

/** Same progress (the settings snapshot caught up with a local write). */
export const sameProgress = (a: OnboardingPrefs, b: OnboardingPrefs): boolean =>
  a.status === b.status &&
  a.step === b.step &&
  a.workspace === b.workspace &&
  a.finished.length === b.finished.length &&
  a.finished.every((s, i) => s === b.finished[i]);
