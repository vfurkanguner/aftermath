/*
 * Cloud 3: whether a managed host counts as in use (its heartbeat's `active`). In use while a turn
 * or card run is running here, while a person is connected (a remote call is live: an open window
 * holds its watch streams), and for `RECENT_USE_MS` after the last remote call. Otherwise idle: the
 * control plane may stop it after its idle minutes.
 */

export const RECENT_USE_MS = 5 * 60 * 1000;

export const hostActive = (
  local: { readonly running: number } | undefined,
  remote: { readonly liveCalls: number; readonly lastCallAt: number },
  nowMs: number,
): boolean => (local?.running ?? 0) > 0 || remote.liveCalls > 0 || (remote.lastCallAt > 0 && nowMs - remote.lastCallAt < RECENT_USE_MS);
