import { useEffect } from "react";
import { useAppSettings } from "@/data/accounts";
import { useProjectsPresence } from "@/data/store";
import { lazyComponent } from "@/lib/lazy-component";
import { isRemoteWindow } from "@/remote/remote-config";
import { dismiss, onboardingView, sameProgress } from "./onboarding-model";
import { forgetWritten, saveOnboarding, setOffering, useOnboardingLocal } from "./onboarding-store";

/*
 * Desktop onboarding host: returning users see nothing, so `onboarding.tsx` (its steps, frame,
 * and cards) loads in its own chunk only when onboarding actually shows.
 */

const OnboardingViews = lazyComponent(() => import("./onboarding").then((m) => m.OnboardingViews));

/** Mounted once by the app: the steps, the one-time offer, or the paused card. */
export function OnboardingHost() {
  const settings = useAppSettings();
  const hasProjects = useProjectsPresence();
  const local = useOnboardingLocal();
  const stored = settings?.onboarding ?? null;
  // The snapshot caught up with this window's last write: the snapshot rules again.
  useEffect(() => {
    if (stored !== null && local.written !== null && sameProgress(stored, local.written)) forgetWritten();
  }, [stored, local.written]);
  const prefs = local.written ?? stored;
  const view = onboardingView({
    prefs,
    hasProjects,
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
  if (local.summary && prefs !== null) return <OnboardingViews kind="done" prefs={prefs} />;
  if (prefs === null || view === "hidden") return null;
  if (view === "offer") return <OnboardingViews kind="offer" prefs={prefs} />;
  if (local.paused) return <OnboardingViews kind="paused" prefs={prefs} />;
  return <OnboardingViews kind="dialog" prefs={prefs} />;
}
