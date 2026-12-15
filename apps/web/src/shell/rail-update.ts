/*
 * The rail's self-update tile (design docs/design/ui-v2/Sidebar.dc.html, under Settings). It only
 * reads the self-update loop's existing state: the status line the host already publishes in the
 * settings (`selfUpdateStatus`, written by packages/server/src/self-update). The mechanism itself is
 * not this tile's business (owner rule: "self update'i elleme").
 */

import { selfUpdatePending } from "@aftermath/contracts";

/**
 * Whether the tile shows its dot: self-update is on and its status line says a new build is coming
 * (waiting for an idle board, building, restarting: the lines the server writes with
 * `selfUpdatePendingStatus`). "Up to date", "Off", an unreadable repo and a commit that failed
 * (never retried) are not an update.
 */
export const updateAvailable = (repoPath: string | null | undefined, status: string | undefined): boolean =>
  repoPath !== null && repoPath !== undefined && status !== undefined && selfUpdatePending(status);

export const UPDATE_HINT = "Update available · rebuild from main and restart";
export const UPDATE_LABEL = "Update Aftermath: new build on main";

/** The tooltip without an update: the loop's own line, or Off when no repo is set. */
export const idleHint = (repoPath: string | null | undefined, status: string | undefined): string =>
  repoPath === null || repoPath === undefined ? "Self-update · Off" : `Self-update · ${status ?? "Up to date"}`;
