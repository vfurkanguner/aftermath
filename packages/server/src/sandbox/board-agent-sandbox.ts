import { agentThreadSandbox, type SandboxMode, type SandboxPrefs } from "@aftermath/contracts";

/**
 * The sandbox a thread the board starts begins with (`createThreadInternal`'s `boardAgent`): the
 * owner's choice (`agentThreadSandbox`, off as shipped), but "on" whatever it says when
 * - the agent runs an unwatched turn only sandboxed (`needsSandbox`: Antigravity, Muse),
 * - the work came from a remote non-owner, or
 * - a thread it comes from is sandboxed or gone (`from`; undefined: gone). A sandboxed agent
 *   therefore cannot make a card to get out of its sandbox.
 */
export const boardAgentSandbox = (p: {
  readonly prefs: SandboxPrefs;
  readonly newChatsLocked: boolean;
  readonly needsSandbox: boolean;
  readonly nonOwner: boolean;
  readonly from: ReadonlyArray<SandboxMode | undefined>;
}): SandboxMode =>
  agentThreadSandbox(p.prefs, p.newChatsLocked) === "on" || p.needsSandbox || p.nonOwner || p.from.some((mode) => mode !== "off")
    ? "on"
    : "off";
