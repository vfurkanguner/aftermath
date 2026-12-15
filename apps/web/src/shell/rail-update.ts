/*
 * The rail's update tile (design docs/design/ui-v2/Sidebar.dc.html, under Settings) and the status
 * bar's update chip. They read the release update's state the host publishes in the settings
 * (`releaseUpdate`, written by packages/server/src/release-update) and nothing else.
 *
 * Active only when a newer release is available (owner 2026-12-15: "update varsa active olsun,
 * yoksa olmasın"): then a click is the owner's "Restart to update". Without one the tile is
 * inactive: dimmed, not clickable, its tooltip "Up to date" (with the last check's time).
 */

import type { ReleaseUpdateView } from "@aftermath/contracts";
import { shortAgo } from "./sidebar-details";

export interface UpdateTile {
  /** Lit: a newer release exists (available, or on its way in after the owner's click). */
  readonly active: boolean;
  /** A click starts the update ("Restart to update"); false while one is already under way. */
  readonly clickable: boolean;
  readonly label: string;
  readonly hint: string;
}

export const UP_TO_DATE = "Up to date";

/** The tile's state from the host's `releaseUpdate` (undefined: a dev run or an older host). */
export const updateTile = (view: ReleaseUpdateView | undefined, now: number): UpdateTile => {
  const version = view?.version;
  if (view === undefined || view.state === "idle" || version === undefined) {
    const checked = view?.checkedAt === undefined ? "" : shortAgo(new Date(view.checkedAt).toISOString(), now);
    const hint = checked === "" ? UP_TO_DATE : `${UP_TO_DATE} · checked ${checked === "now" ? "just now" : `${checked} ago`}`;
    return { active: false, clickable: false, label: UP_TO_DATE, hint };
  }
  switch (view.state) {
    case "available":
      return { active: true, clickable: true, label: `Restart to update to Aftermath ${version}`, hint: `Aftermath ${version} is available · Restart to update` };
    case "failed":
      return {
        active: true,
        clickable: true,
        label: `Retry the update to Aftermath ${version}`,
        hint: `Update to ${version} failed${view.message === undefined ? "" : `: ${view.message}`} · click to try again`,
      };
    case "downloading":
      return { active: true, clickable: false, label: `Downloading Aftermath ${version}`, hint: `Downloading and verifying Aftermath ${version}…` };
    case "waiting":
      return { active: true, clickable: false, label: `Aftermath ${version} waits for running cards`, hint: `Aftermath ${version} installs and restarts once no card is running` };
    case "installing":
      return { active: true, clickable: false, label: `Restarting into Aftermath ${version}`, hint: `Restarting into Aftermath ${version}…` };
  }
};
