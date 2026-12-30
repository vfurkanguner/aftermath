/*
 * The status bar's update pill, for an update whose toast (`update-toast.tsx`) was put off or that is installing (UI v3: the update left the rail for the status bar). It reads the
 * release update's state the host publishes in the settings (`releaseUpdate`, written by
 * packages/server/src/release-update) and nothing else.
 *
 * Active only when a newer release is available (owner 2026-12-15: "update varsa active olsun,
 * yoksa olmasın"): then the pill shows and a click is the owner's "Restart to update". Without one
 * there is no pill (the state is "Up to date", with the last check's time).
 */

import type { ReleaseUpdateView } from "@aftermath/contracts";
import { shortAgo } from "./sidebar-details";

export interface UpdateTile {
  /** Lit: a newer release exists (available, or on its way in after the owner's click). */
  readonly active: boolean;
  /** A click starts the update ("Restart to update"); false while one is already under way. */
  readonly clickable: boolean;
  /** The click opens the release's page instead. */
  readonly byHand?: boolean;
  readonly label: string;
  readonly hint: string;
  /** Short pill text shown in the status bar when `active` is true (e.g. `Update 0.0.9`). */
  readonly badge?: string;
}

export const UP_TO_DATE = "Up to date";

/** The update's state from the host's `releaseUpdate` (undefined: a dev run or an older host). */
export const updateTile = (view: ReleaseUpdateView | undefined, now: number): UpdateTile => {
  const version = view?.version;
  if (view === undefined || view.state === "idle" || version === undefined) {
    const checked = view?.checkedAt === undefined ? "" : shortAgo(new Date(view.checkedAt).toISOString(), now);
    const hint = checked === "" ? UP_TO_DATE : `${UP_TO_DATE} · checked ${checked === "now" ? "just now" : `${checked} ago`}`;
    return { active: false, clickable: false, label: UP_TO_DATE, hint };
  }
  switch (view.state) {
    case "available":
      if (view.byHand === true) {
        return { active: true, clickable: true, byHand: true, label: `Download Aftermath ${version}`, hint: `Aftermath ${version} is out · Download it`, badge: `Update ${version}` };
      }
      return {
        active: true,
        clickable: true,
        label: `Restart to update to Aftermath ${version}`,
        hint: `Aftermath ${version} is available · Restart to update`,
        badge: `Update ${version}`,
      };
    case "failed":
      return {
        active: true,
        clickable: true,
        label: `Retry the update to Aftermath ${version}`,
        hint: `Update to ${version} failed${view.message === undefined ? "" : `: ${view.message}`} · click to try again`,
        badge: `Retry ${version}`,
      };
    case "downloading":
      return {
        active: true,
        clickable: false,
        label: `Downloading Aftermath ${version}`,
        hint: `Downloading and verifying Aftermath ${version}…`,
        badge: "Downloading…",
      };
    case "waiting":
      return {
        active: true,
        clickable: false,
        label: `Aftermath ${version} waits for running cards`,
        hint: `Aftermath ${version} installs and restarts once no card is running`,
        badge: "Waiting…",
      };
    case "installing":
      return {
        active: true,
        clickable: false,
        label: `Restarting into Aftermath ${version}`,
        hint: `Restarting into Aftermath ${version}…`,
        badge: "Updating…",
      };
  }
};
