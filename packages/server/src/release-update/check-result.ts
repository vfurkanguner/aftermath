import type { ReleaseUpdateView } from "@aftermath/contracts";
import type { NotificationText } from "../notify/copy.js";

/**
 * AFT-657: what the menu bar's "Check for Updates…" found, as a notification. `before` and `after`:
 * the updater's view around the check (a check that did not reach GitHub leaves `checkedAt` as it
 * was). Undefined: a build that checks for no update (not a packaged app).
 */
export const updateCheckText = (before: ReleaseUpdateView | undefined, after: ReleaseUpdateView | undefined, version: string): NotificationText => {
  if (after === undefined) return { title: "No update check", body: "This build of Aftermath does not check for updates." };
  switch (after.state) {
    case "downloading":
      return { title: "Update available", body: `Aftermath ${after.version ?? ""} is downloading.`.replace("  ", " ") };
    case "waiting":
    case "installing":
      return { title: "Updating Aftermath", body: `Version ${after.version ?? "a newer one"} is being installed.` };
    case "available":
    case "failed":
      return { title: "Update available", body: `Aftermath ${after.version ?? ""} ${after.byHand === true ? "is out. Open Aftermath to download it." : "is ready. Open Aftermath and restart to update."}`.replace("  ", " ") };
    case "idle":
      return after.checkedAt === before?.checkedAt
        ? { title: "Could not check for updates", body: "Check your connection, then try again." }
        : { title: "Aftermath is up to date", body: `Version ${version} is the newest.` };
  }
};
