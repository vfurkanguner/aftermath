import type { OnboardingPrefs, OnboardingStep, SignInOptions } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { Illustration, type IllustrationName } from "@/components/ui/illustration";
import { Stepper } from "@/components/ui/stepper";
import { useAppSettings } from "@/data/accounts";
import { call } from "@/data/connection";
import { useWorkspace } from "@/data/store";
import { isRemoteWindow } from "@/remote/remote-config";
import { advance, dismiss, onboardingView, previousStep, restart, sameProgress, shownStep, visibleSteps } from "./onboarding-model";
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

/** UI 9: each step's illustration (the agent account is an account to sign in, in its own hue). */
const STEP_ILLUSTRATION: Readonly<Record<OnboardingStep, IllustrationName>> = {
  welcome: "welcome",
  workspace: "machines",
  agents: "signIn",
  machines: "machines",
  project: "emptyBoard",
  "sign-in": "signIn",
  prefs: "welcome",
  phone: "phonePairing",
};

const NO_OPTIONS: SignInOptions = { account: false, ownerExists: false, accountLinked: false, accountConnected: false };
const COPY_SKIP_ALL = "Skip setup";
const COPY_BACK = "Back";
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

/** The steps: a stepper, the step's title and body, and Back · Skip · Continue under it. */
function OnboardingDialog({ prefs }: { readonly prefs: OnboardingPrefs }) {
  const settings = useAppSettings();
  const options = useSignInOptions(prefs.step);
  const accountSignIn = options?.account === true;
  const steps = visibleSteps(accountSignIn);
  const step = shownStep(prefs.step, steps);
  const previous = previousStep(step, steps);
  const last = steps[steps.length - 1] === step;
  const copy = STEP_COPY[step];
  // Which steps show depends on the build (Sign in): nothing is drawn until that is known.
  if (options === null) return null;

  const go = (to: OnboardingStep) => void saveOnboarding({ ...prefs, status: "open", step: to });
  const leave = (finished: boolean) => {
    // Past the last step (Finish or Later): the summary takes the dialog's place.
    if (last) showSummary();
    void saveOnboarding(advance({ ...prefs, step }, step, steps, finished));
  };
  const skipAll = () => void saveOnboarding(dismiss(prefs));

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
      <ProjectStep />
    ) : step === "sign-in" ? (
      <SignInStep />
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
        className="flex max-h-[90dvh] w-180 max-w-[94vw] flex-col gap-0 overflow-hidden rounded-xl border-border bg-bg p-0 sm:max-w-[94vw]"
      >
        <header className="flex flex-col gap-6 border-b border-border px-6 py-6">
          <Stepper
            data-testid="onboarding-stepper"
            aria-label="Setup steps"
            steps={steps.map((id) => ({ id, label: STEP_COPY[id].label }))}
            current={step}
            done={prefs.finished}
          />
          {/* UI 9: each step's illustration beside its words; one size for every step, so moving
              on never shifts the layout, and left out on a narrow window instead of squeezing. */}
          <div className="flex items-center gap-6">
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <DialogTitle className="text-ui-title font-semibold text-text">{copy.title}</DialogTitle>
              <DialogDescription className="text-ui-base text-text-muted">{copy.description}</DialogDescription>
            </div>
            <Illustration data-testid="onboarding-illustration" name={STEP_ILLUSTRATION[step]} hue={step === "agents" ? "violet" : undefined} size="sm" className="max-sm:hidden" />
          </div>
        </header>
        {/* `key`: each step starts scrolled to the top, with its own state. */}
        <div key={step} className="min-h-0 flex-1 overflow-y-auto px-6 py-6">
          {body}
        </div>
        <footer className="flex items-center gap-2 border-t border-border px-6 py-4">
          <Button data-testid="onboarding-skip-all" variant="ghost" size="sm" className="mr-auto" onClick={skipAll}>
            {COPY_SKIP_ALL}
          </Button>
          {previous === null ? null : (
            <Button data-testid="onboarding-back" variant="secondary" size="sm" onClick={() => go(previous)}>
              <Icon name="arrowLeft" size="sm" />
              {COPY_BACK}
            </Button>
          )}
          {step === "welcome" ? null : (
            <Button data-testid="onboarding-skip" variant="secondary" size="sm" onClick={() => leave(false)}>
              {step === "sign-in" ? COPY_SKIP_FOR_NOW : step === "phone" ? COPY_LATER : COPY_SKIP}
            </Button>
          )}
          <Button data-testid="onboarding-continue" variant="default" size="sm" onClick={() => leave(true)}>
            {step === "welcome" ? COPY_GET_STARTED : last ? COPY_FINISH : COPY_CONTINUE}
            {last ? null : <Icon name="arrowRight" size="sm" />}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
