import { MACHINES_COPY, type Machine, type SshConnectFailure, type SshHost } from "@aftermath/contracts";

/* The machine picker's pure parts: its groups, and what each row may do (tested on their own). */

/**
 * The menu's groups: the owner's other machines (Macs, own servers), the SSH hosts not connected
 * yet (AFT-644: picking one connects, then moves), then cloud hosts. An SSH host that is connected,
 * or already a machine of the list, is never offered again; each alias once.
 */
export const groupMachines = (
  machines: ReadonlyArray<Machine>,
  sshHosts: ReadonlyArray<SshHost> = [],
): { own: ReadonlyArray<Machine>; cloud: ReadonlyArray<Machine>; ssh: ReadonlyArray<SshHost> } => {
  const ids = new Set(machines.map((m) => m.id));
  const seen = new Set<string>();
  const ssh = sshHosts.filter((h) => {
    if (h.state === "connected" || (h.machineId !== null && ids.has(h.machineId)) || seen.has(h.alias)) return false;
    seen.add(h.alias);
    return true;
  });
  return { own: machines.filter((m) => m.kind === "mac" || m.kind === "server"), cloud: machines.filter((m) => m.kind === "cloud"), ssh };
};

/**
 * A final SSH failure's way out (AFT-644): a terminal with `ssh <alias>` for a host that asks for a
 * password or a second factor; Settings › Machines for a key or a sign-in to sort out; null when
 * trying again is the way (an unreachable host, a failed install).
 */
export const sshFailureAction = (reason: SshConnectFailure): "terminal" | "settings" | null =>
  reason === "needs-input" ? "terminal" : reason === "host-key-unknown" || reason === "auth-failed" || reason === "not-signed-in" ? "settings" : null;

/** Why a machine cannot take the chat now; null when it can. */
export const blockedBy = (m: Machine): string | null => {
  if (!m.connected) return MACHINES_COPY.noRoute;
  if (m.problem !== null) return MACHINES_COPY.problems[m.problem];
  if (m.state === "offline" || m.state === "asleep") return MACHINES_COPY.states[m.state];
  return null;
};

/** A paired cloud host that sleeps to save cost: picking it wakes it rather than being refused. */
export const wakeable = (m: Machine): boolean => m.kind === "cloud" && m.connected && m.problem === null && m.state === "asleep";

