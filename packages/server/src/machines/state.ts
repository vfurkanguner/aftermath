import type { MachineKind, MachineProblem, MachineState, RemoteLinkState } from "@aftermath/contracts";

/*
 * A machine's honest state: only what was observed. A machine is
 * `done` only when it is reachable now and its workspace was seen with nothing running and nothing
 * waiting; a machine nobody reached is `unknown`, never `done`.
 */

/** What the machine's workspace showed, the last time it was seen (threads and card runs). */
export interface ObservedActivity {
  readonly running: number;
  readonly waiting: number;
}

export interface StateInput {
  readonly kind: MachineKind;
  /** The live link's state; undefined when there is no link (nothing dialed it). */
  readonly link: RemoteLinkState | undefined;
  /** The workspace as seen over the live link; undefined until a view arrived. This Mac's own always. */
  readonly activity: ObservedActivity | undefined;
  /** The last dial failed: `connecting` then only means that it was never online since the link was made. */
  readonly dialFailed?: boolean | undefined;
  /** A cloud host its control plane reports stopped (Cloud 3). */
  readonly asleep?: boolean | undefined;
  /** It was reached from here before (a last-seen time exists). */
  readonly everSeen: boolean;
}

/** The link is being made: in its first dial, or up with its workspace not seen yet. */
export const isConnecting = (input: Omit<StateInput, "kind" | "everSeen">): boolean =>
  (input.link === "connecting" && input.dialFailed !== true && input.asleep !== true) || (input.link === "online" && input.activity === undefined);

const fromActivity = (a: ObservedActivity): MachineState => (a.waiting > 0 ? "waiting" : a.running > 0 ? "working" : "done");

/** The link states that need the owner, shown as the machine's problem. */
export const problemOf = (link: RemoteLinkState | undefined): MachineProblem | null => {
  switch (link) {
    case "identity-changed":
    case "removed":
    case "host-signed-out":
    case "version-mismatch":
    case "clock-skew":
      return link;
    default:
      return null;
  }
};

export const machineState = (input: StateInput): MachineState => {
  if (input.kind === "this-mac") return input.activity === undefined ? "unknown" : fromActivity(input.activity);
  if (input.link === "online") return input.activity === undefined ? "unknown" : fromActivity(input.activity);
  if (input.asleep === true) return "asleep";
  switch (input.link) {
    case undefined:
      // Nothing dialed it yet: nobody knows (seen before or not).
      return "unknown";
    case "connecting":
      // The first dial is under way: nobody knows. Once it failed, one reached before is not reached now.
      return input.dialFailed === true && input.everSeen ? "offline" : "unknown";
    case "reconnecting":
    case "clock-skew":
      return "offline";
    default:
      // A final state: it cannot be used until the owner acts (the problem says why).
      return input.everSeen ? "offline" : "unknown";
  }
};

/** Counts a workspace view (`WatchWorkspace`'s value): threads running, and threads waiting for the owner. */
export const activityOfWorkspace = (value: unknown): ObservedActivity => {
  let running = 0;
  let waiting = 0;
  const projects = (value as { projects?: unknown } | null)?.projects;
  if (!Array.isArray(projects)) return { running, waiting };
  for (const p of projects) {
    const threads = (p as { threads?: unknown } | null)?.threads;
    if (!Array.isArray(threads)) continue;
    for (const t of threads) {
      const status = (t as { status?: unknown } | null)?.status;
      if (status === "running") running += 1;
      else if (status === "awaiting-approval") waiting += 1;
    }
  }
  return { running, waiting };
};
