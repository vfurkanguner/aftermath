import type { OnboardingPrefs, OnboardingStep, SignInOptions } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { AftermathMark } from "@/chat/aftermath-mark";
import { useAppSettings } from "@/data/accounts";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { useSignIn } from "@/settings/sign-in-section";
import { advance, dismiss, onboardingView, restart, sameProgress, shownStep, visibleSteps } from "./onboarding-model";
import { forgetWritten, pauseOnboarding, resumeOnboarding, saveOnboarding, setOffering, showSummary, useOnboardingLocal } from "./onboarding-store";
import { MachinesStep, ProjectStep } from "./onboarding-machines-projects";
import { DoneDialog, PhoneStep, PrefsStep } from "./onboarding-finish";
import { AgentsStep, SignInStep, STEP_COPY, WelcomeStep, WorkspaceStep } from "./onboarding-steps";

/*
 * Desktop onboarding (spec 2026-12-11, "Desktop"; UI v2 order): on first launch, Welcome → Sign in
 * (optional; only with an auth Worker) → workspace → the agents on this Mac → machines → projects →
 * preferences → your phone, then a summary with first things to do. Every step skippable, the
 * whole of it too; where it stands is stored in the server's settings, so a relaunch reopens it at
 * the same step and a finished or skipped setup never comes back unless Settings → "Run setup
 * again" asks. An existing user (projects already there) is offered it once, never forced.
 */

const NO_OPTIONS: SignInOptions = { account: false, ownerExists: false, accountLinked: false, accountConnected: false };
const COPY_SKIP_ALL = "Skip setup";
const COPY_SKIP = "Skip";
const COPY_SKIP_FOR_NOW = "Skip for now";
const COPY_LATER = "Later";
const COPY_GET_STARTED = "Get started";
const COPY_CONTINUE = "Continue";
const COPY_FINISH = "Finish";
const COPY_OFFER_TITLE = "Set up Aftermath";
const COPY_OFFER_BODY = "A short setup: sign-in, your workspace, agents, machines, projects, preferences and your phone. You can also run it later from Settings.";
const COPY_OFFER_START = "Start setup";
const COPY_OFFER_DISMISS = "Not now";
const COPY_PAUSED_TITLE = "Setup is waiting";
const COPY_PAUSED_BODY = "Finish logging in in the terminal, then pick up where you left off.";
const COPY_RESUME = "Resume setup";

/** This build's sign-in options (whether it has an auth Worker), read again as setup moves on. */
function useSignInOptions(key: string): SignInOptions | null {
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

/** Mounted once by the app: the steps, the one-time offer, or the paused card. */
export function OnboardingHost() {
  const settings = useAppSettings();
  const workspace = useWorkspace();
  const local = useOnboardingLocal();
  const stored = settings?.onboarding ?? null;
  // The snapshot caught up with this window's last write: the snapshot rules again.
  useEffect(() => {
    if (stored !== null && local.written !== null && sameProgress(stored, local.written)) forgetWritten();
  }, [stored, local.written]);
  const prefs = local.written ?? stored;
  const view = onboardingView({
    prefs,
    hasProjects: workspace === null ? null : workspace.projects.length > 0,
    remoteWindow: isRemoteWindow(),
    offering: local.offering,
  });

  // Shown for the first time: stored as `open`, so a relaunch mid-way reopens it (projects added
  // by then or not) instead of turning it into the offer. The offer is stored `done` as it first
  // shows: it is offered once, answered or ignored, and removing every project later never turns
  // it into the full setup unasked.
  useEffect(() => {
    if (prefs === null || prefs.status !== "new") return;
    if (view === "open") void saveOnboarding({ ...prefs, status: "open" });
    else if (view === "offer") {
      setOffering(true);
      void saveOnboarding(dismiss(prefs));
    }
  }, [view, prefs]);

  // Just finished here: the summary, whatever the stored status says now.
  if (local.summary && prefs !== null) return <DoneDialog prefs={prefs} />;
  if (prefs === null || view === "hidden") return null;
  if (view === "offer") return <OfferCard prefs={prefs} />;
  if (local.paused) return <PausedCard prefs={prefs} />;
  return <OnboardingDialog prefs={prefs} />;
}

/** A small card at the window's bottom right (the one-time offer, the paused setup). */
function CornerCard({
  testId,
  title,
  body,
  primary,
  secondary,
}: {
  readonly testId: string;
  readonly title: string;
  readonly body: string;
  readonly primary: { readonly testId: string; readonly label: string; readonly onClick: () => void };
  readonly secondary: { readonly testId: string; readonly label: string; readonly onClick: () => void };
}) {
  return (
    <Card data-testid={testId} role="region" aria-label={title} className="fixed right-4 bottom-4 z-40 w-80 shadow-lg">
      <CardHeader className="pb-4">
        <Icon name="tip" size="md" className="mt-0.5 text-tint" />
        <div className="flex min-w-0 flex-col gap-1">
          <CardTitle>{title}</CardTitle>
          <CardDescription>{body}</CardDescription>
        </div>
      </CardHeader>
      <CardFooter>
        <Button data-testid={secondary.testId} variant="secondary" size="sm" onClick={secondary.onClick}>
          {secondary.label}
        </Button>
        <Button data-testid={primary.testId} variant="default" size="sm" onClick={primary.onClick}>
          {primary.label}
        </Button>
      </CardFooter>
    </Card>
  );
}

/** An existing user's one-time offer: Start opens the steps, Not now never shows it again. */
function OfferCard({ prefs }: { readonly prefs: OnboardingPrefs }) {
  return (
    <CornerCard
      testId="onboarding-offer"
      title={COPY_OFFER_TITLE}
      body={COPY_OFFER_BODY}
      primary={{
        testId: "onboarding-offer-start",
        label: COPY_OFFER_START,
        onClick: () => {
          setOffering(false);
          void saveOnboarding(restart(prefs));
        },
      }}
      secondary={{
        testId: "onboarding-offer-dismiss",
        label: COPY_OFFER_DISMISS,
        onClick: () => {
          setOffering(false);
          void saveOnboarding(dismiss(prefs));
        },
      }}
    />
  );
}

/** The steps stepped aside for a login in a terminal: Resume brings them back where they were. */
function PausedCard({ prefs }: { readonly prefs: OnboardingPrefs }) {
  return (
    <CornerCard
      testId="onboarding-paused"
      title={COPY_PAUSED_TITLE}
      body={COPY_PAUSED_BODY}
      primary={{ testId: "onboarding-resume", label: COPY_RESUME, onClick: resumeOnboarding }}
      secondary={{ testId: "onboarding-skip-all", label: COPY_SKIP_ALL, onClick: () => void saveOnboarding(dismiss(prefs)) }}
    />
  );
}

/** The step list's icon per step (design: Onboarding.dc.html); a step behind the current one shows a check. */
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

const COPY_FRAME_TITLE = "Set up Aftermath";
const COPY_SIGNED_IN = "Signed in";
const COPY_EVERY_STEP = "Every step can be skipped. Run it again from Settings › General";
const COPY_PROGRESS = (n: number, of: number) => `Step ${n} of ${of}`;

/** One row of the step list: its icon dot (a check once behind), its label, optional trailing words. */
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
  readonly state: "past" | "current" | "next";
  readonly onGo: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      data-slot="stepper-step"
      data-step={step}
      data-state={state}
      aria-current={state === "current" ? "step" : undefined}
      onClick={onGo}
      className={cn(
        "flex h-8.5 w-full items-center gap-2.5 rounded-md px-2 text-left text-ui-base outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none",
        state === "current" ? "bg-selection text-text" : state === "past" ? "text-text hover:bg-surface-2" : "text-text-muted hover:bg-surface-2",
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-full",
          state === "past" ? "bg-status-success-bg text-status-success" : state === "current" ? "bg-tint-fill text-tint-foreground" : "bg-surface-2 text-text-muted",
        )}
      >
        <Icon name={state === "past" ? "check" : STEP_ICON[step]} size="auto" className="size-3" />
      </span>
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {trailing === undefined ? null : <span className="min-w-0 truncate text-ui-xs text-text-muted">{trailing}</span>}
    </button>
  );
}

/**
 * The frame every step shares (UI v2, Onboarding.dc.html): a 1000 × 640 card with the step list on
 * the left (who is signed in, a dot per step, a note that every step can be skipped), the step's
 * title, words and body on the right, and "Step N of M" · Skip · Continue under them. A row of the
 * list goes to its step; Escape steps aside (the paused card offers Resume or Skip setup).
 */
function OnboardingDialog({ prefs }: { readonly prefs: OnboardingPrefs }) {
  const settings = useAppSettings();
  const options = useSignInOptions(prefs.step);
  const signIn = useSignIn().state;
  const accountSignIn = options?.account === true;
  const steps = visibleSteps(accountSignIn);
  const step = shownStep(prefs.step, steps);
  const last = steps[steps.length - 1] === step;
  const copy = STEP_COPY[step];
  // A step may hold work Continue finishes first (the projects step adds the picked repositories);
  // while it runs, Skip and the list are off too, so its late `leave(true)` never overwrites a move.
  const beforeContinue = useRef<(() => Promise<boolean>) | null>(null);
  const [leaving, setLeaving] = useState(false);
  // Which steps show depends on the build (Sign in): nothing is drawn until that is known.
  if (options === null) return null;

  const go = (to: OnboardingStep) => void saveOnboarding({ ...prefs, status: "open", step: to });
  const leave = (finished: boolean) => {
    // Past the last step (Finish or Later): the summary takes the dialog's place.
    if (last) showSummary();
    void saveOnboarding(advance({ ...prefs, step }, step, steps, finished));
  };
  const onContinue = async () => {
    const first = beforeContinue.current;
    if (first !== null) {
      setLeaving(true);
      const ok = await first().catch(() => false);
      setLeaving(false);
      if (!ok) return;
    }
    leave(true);
  };
  // The list: Sign in at its head (as "Signed in" with the email once done), then the steps.
  const listed: ReadonlyArray<OnboardingStep> = steps.filter((s) => s !== "welcome" && s !== "sign-in");
  const at = steps.indexOf(step);
  const stateOf = (s: OnboardingStep) => (s === step ? "current" : steps.indexOf(s) < at ? "past" : "next");
  const counted = listed.indexOf(step);

  const body =
    step === "welcome" ? (
      <WelcomeStep accountSignIn={accountSignIn} />
    ) : step === "workspace" ? (
      <WorkspaceStep prefs={prefs} onPick={(workspace) => void saveOnboarding({ ...prefs, step, workspace })} />
    ) : step === "agents" ? (
      <AgentsStep />
    ) : step === "machines" ? (
      <MachinesStep />
    ) : step === "project" ? (
      <ProjectStep beforeContinue={beforeContinue} />
    ) : step === "sign-in" ? (
      <SignInStep options={options} />
    ) : step === "prefs" ? (
      settings === null ? null : <PrefsStep settings={settings} />
    ) : (
      <PhoneStep options={options} onSignIn={accountSignIn ? () => go("sign-in") : null} />
    );

  return (
    // Escape or a click outside only steps aside: the stored progress stays, a card offers Resume.
    <Dialog open onOpenChange={(open) => (open ? undefined : pauseOnboarding())}>
      <DialogContent
        data-testid="onboarding"
        data-step={step}
        showCloseButton={false}
        className="flex h-160 max-h-[90dvh] w-250 max-w-[94vw] flex-row gap-0 overflow-hidden rounded-frame border-border bg-surface p-0 sm:max-w-[94vw]"
      >
        <nav data-testid="onboarding-stepper" aria-label="Setup steps" className="flex w-58 shrink-0 flex-col gap-0.5 border-r border-border px-3 py-6 max-sm:hidden">
          <div className="flex items-center gap-2.5 px-2 pb-5">
            <span aria-hidden="true" className="flex size-7 items-center justify-center rounded-md bg-surface-2 text-text ring-1 ring-border">
              <AftermathMark className="w-4" />
            </span>
            <span className="text-ui-base font-semibold text-text">{COPY_FRAME_TITLE}</span>
          </div>
          {accountSignIn ? (
            <StepRow
              step="sign-in"
              label={signIn.signedIn ? COPY_SIGNED_IN : STEP_COPY["sign-in"].label}
              trailing={signIn.signedIn ? (signIn.email ?? undefined) : undefined}
              // The check means signed in: skipped ("Skip for now") stays a step still to do.
              state={step === "sign-in" ? "current" : signIn.signedIn ? "past" : "next"}
              onGo={() => go("sign-in")}
              disabled={leaving}
            />
          ) : null}
          {listed.map((s) => (
            <StepRow key={s} step={s} label={STEP_COPY[s].label} state={stateOf(s)} onGo={() => go(s)} disabled={leaving} />
          ))}
          <span className="flex-1" />
          <span className="px-2 text-ui-sm text-text-muted">{COPY_EVERY_STEP}</span>
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          {/* `key`: each step starts scrolled to the top, with its own state. */}
          <div key={step} data-testid="onboarding-body" className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-10 pt-9 pb-6">
            {/* UI v2 Goal 6: the sign-in screen brings its own headline (SignIn.dc.html); the
                frame's title stays for screen readers only. */}
            {step === "sign-in" ? (
              <div className="sr-only">
                <DialogTitle>{copy.title}</DialogTitle>
                <DialogDescription>{copy.description}</DialogDescription>
              </div>
            ) : (
              <header className="flex flex-col gap-1.5">
                <DialogTitle className="text-ui-page leading-(--line-height-ui-page) font-semibold text-text">{copy.title}</DialogTitle>
                <DialogDescription className="max-w-140 text-ui-base leading-5 text-text-muted">{copy.description}</DialogDescription>
              </header>
            )}
            {body}
          </div>
          <footer data-testid="onboarding-footer" className="flex shrink-0 items-center gap-2 border-t border-border py-3.5 pr-5 pl-10">
            <span data-testid="onboarding-progress" className="flex-1 text-ui-sm text-text-muted">
              {counted < 0 ? "" : COPY_PROGRESS(counted + 1, listed.length)}
            </span>
            {step === "welcome" ? null : (
              <Button data-testid="onboarding-skip" variant="ghost" size="sm" className="h-8.5 px-3 text-text-muted" disabled={leaving} onClick={() => leave(false)}>
                {step === "sign-in" ? COPY_SKIP_FOR_NOW : step === "phone" ? COPY_LATER : COPY_SKIP}
              </Button>
            )}
            <Button data-testid="onboarding-continue" variant="default" size="sm" className="h-8.5 rounded-tile px-4.5" disabled={leaving} onClick={() => void onContinue()}>
              {step === "welcome" ? COPY_GET_STARTED : last ? COPY_FINISH : COPY_CONTINUE}
            </Button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  );
}
