import { allAllowedHosts, type AllowedHosts, blockedHostOf, type CardActivity, hostAllowed } from "@aftermath/contracts";

/** The hosts the card's activity says were refused, newest first, that `allowed` still refuses. */
export const stillBlocked = (activity: readonly CardActivity[], allowed: AllowedHosts): ReadonlyArray<string> => {
  if (!allowed.on) return [];
  const list = allAllowedHosts(allowed);
  const hosts = activity.map((a) => blockedHostOf(a.text)).filter((h): h is string => h !== null && !hostAllowed(h, list));
  return [...new Set(hosts.reverse())];
};
