import { type SshConnectFailed, type SshHost, SSH_HOSTS_COPY } from "@aftermath/contracts";
import type { StatusTone } from "@/components/ui/status";

/* AFT-525: the words and tones of the SSH hosts list (pure, so they are tested on their own). */

export const sshStateTone = (h: Pick<SshHost, "state">): StatusTone =>
  h.state === "connected" ? "success" : h.state === "connecting" ? "running" : h.state === "failed" ? "danger" : "neutral";

/** The failure in words: the copy for its reason, with the alias and ssh's own detail filled in. */
export const sshFailureText = (alias: string, failure: { readonly reason: SshConnectFailed["reason"]; readonly detail: string }): string => {
  const copy = SSH_HOSTS_COPY.failures[failure.reason].replace("{alias}", alias);
  // A copy that ends in " ({detail})" drops the brackets when ssh said nothing.
  return failure.detail.trim() === "" ? copy.replace(/ ?\(\{detail\}\)/, "").replace("{detail}", "") : copy.replace("{detail}", failure.detail);
};

/** The error a ConnectSshHost call failed with, when it is not already on the host's row. */
export const sshCallFailureText = (alias: string, error: unknown): string => {
  const e = error as Partial<SshConnectFailed> | undefined;
  return sshFailureText(alias, e?.reason === undefined ? { reason: "unreachable", detail: "" } : { reason: e.reason, detail: e.detail ?? "" });
};

/** The row's button: Connect, Try again after a failure; none while connecting or connected. */
export const sshAction = (h: Pick<SshHost, "state">): "connect" | "retry" | null =>
  h.state === "not-connected" ? "connect" : h.state === "failed" ? "retry" : null;

export const hashedNote = (n: number): string | null => (n === 0 ? null : SSH_HOSTS_COPY.hashed.replace("{n}", String(n)));

/** AFT-647: how the server there runs, and why ("Runs until the remote restarts (systemd user unit): linger refused …"). */
export const sshRunsAsText = (r: NonNullable<SshHost["runsAs"]>): string =>
  `${SSH_HOSTS_COPY.runsAs[r.mode]} (${SSH_HOSTS_COPY.managers[r.manager]})${r.note.trim() === "" ? "" : `: ${r.note.trim()}`}`;

/** AFT-647: a host this Mac holds (connected, or saved and coming back) can be removed. */
export const sshCanRemove = (h: Pick<SshHost, "machineId">): boolean => h.machineId !== null;
