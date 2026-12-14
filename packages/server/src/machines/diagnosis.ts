import type { ConnectError, LocalNetworkState, MachineRoute, StageResult } from "@aftermath/contracts";

/*
 * Staged connection diagnosis (Cloud 2; t3code's staged check is the bar): this device → network →
 * host → Aftermath on the host. Each stage says what was seen and, when it failed, what to do. The
 * first failed stage is the answer: the stages after it are `skipped` (they could not be checked), so
 * a vague "can't connect" never stands in for "macOS blocked us" (the 2026-12-11 pairing lesson).
 */

export type NetworkProbe =
  | "no-route-known"
  /** A cloud host its control plane reports not awake: not dialed (that would not wake it, and nothing should). */
  | { readonly asleep: "asleep" | "waking" | "wake_failed" | "failed" | "removing"; readonly detail: string | null }
  | {
      readonly route: MachineRoute;
      /** `host:port` as dialed. */
      readonly target: string;
      readonly result: "ok" | ConnectError;
    };

export interface Probes {
  readonly device: {
    /** Any non-loopback interface is up. */
    readonly online: boolean;
    /** macOS Local Network permission, for machines reached on the LAN. */
    readonly localNetwork?: LocalNetworkState | undefined;
  };
  readonly network: NetworkProbe;
  /**
   * The Noise handshake against the saved key: `refused` (dropped: key unknown there),
   * `identity-changed`; `not-connected`: this Mac has never been admitted there (no saved key).
   */
  readonly host: "ok" | "refused" | "identity-changed" | "not-connected" | "no-answer";
  /** `GetAppInfo` over the signed channel, or the host's own close code. */
  readonly aftermath: "ok" | "version-mismatch" | "removed" | "host-signed-out" | "clock-skew" | "no-answer";
}

const ok = (stage: StageResult["stage"], text: string): StageResult => ({ stage, status: "ok", text });
const failed = (stage: StageResult["stage"], text: string, fix: string): StageResult => ({ stage, status: "failed", text, fix });

const deviceStage = (p: Probes, lan: boolean): StageResult => {
  if (!p.device.online) return failed("device", "This device has no network connection.", "Turn on Wi-Fi or plug in a network cable, then check again.");
  if (lan && p.device.localNetwork === "denied")
    return failed(
      "device",
      "macOS is blocking Aftermath from reaching machines on this network.",
      "Turn Aftermath on under System Settings › Privacy & Security › Local Network, then quit and reopen Aftermath.",
    );
  return ok("device", "This device is online.");
};

const networkStage = (p: Probes): StageResult => {
  const n = p.network;
  if (n === "no-route-known")
    return failed("network", "No address is known for this machine.", "Add it again with its pair link, or turn on Tailscale on both machines.");
  if ("asleep" in n) {
    switch (n.asleep) {
      case "waking":
        return failed("network", "It is waking up.", "Wait a moment, then check again.");
      case "wake_failed":
        return failed("network", `It did not wake${n.detail === null ? "" : `: ${n.detail}`}`, "Press Try again to wake it.");
      case "failed":
        return failed("network", `It was not created${n.detail === null ? "" : `: ${n.detail}`}`, "Remove it and create it again.");
      case "removing":
        return failed("network", "It is being removed.", "Nothing to do here.");
      default:
        return failed("network", "It is asleep to save cost; it was not dialed.", "Press Wake to start it.");
    }
  }
  if (n.result === "ok") return ok("network", `Reached ${n.target}.`);
  const tailnet = n.route === "tailnet";
  switch (n.result) {
    case "not-found":
      return failed("network", `The name in ${n.target} could not be found.`, tailnet ? "Turn on Tailscale on this device." : "Check the address, or this device's DNS.");
    case "refused":
      return failed(
        "network",
        `Nothing answered on ${n.target} (connection refused).`,
        "Check that Aftermath runs there and that its port is open in the machine's firewall.",
      );
    case "timeout":
      return failed(
        "network",
        `${n.target} did not answer in time.`,
        tailnet ? "Check that Tailscale is connected on both machines." : "The machine may be off, or a firewall drops the connection. Check that it is on.",
      );
    case "no-route":
      return failed("network", `This device has no route to ${n.target}.`, tailnet ? "Turn on Tailscale on this device." : "Check that both machines are on a network that lets them reach each other.");
    default:
      return failed("network", `The connection to ${n.target} failed.`, "Check this device's connection, then check again.");
  }
};

const hostStage = (p: Probes): StageResult => {
  switch (p.host) {
    case "ok":
      return ok("host", "The machine proved its saved identity.");
    case "identity-changed":
      return failed("host", "The machine answered with another key than the one saved here.", "Compare the fingerprints. If it was reinstalled or reset, forget it and connect again.");
    case "not-connected":
      return failed("host", "The machine answers, but this Mac has not connected to it yet.", "Use Connect to let this Mac in.");
    case "refused":
      return failed("host", "The machine does not know this Mac's key any more.", "Its access for this Mac was removed or the machine was reset. Connect again.");
    default:
      return failed("host", "The machine accepted the connection but never finished the secure handshake.", "Restart Aftermath on the machine, then check again.");
  }
};

const aftermathStage = (p: Probes): StageResult => {
  switch (p.aftermath) {
    case "ok":
      return ok("aftermath", "Aftermath answers on the machine.");
    case "version-mismatch":
      return failed("aftermath", "The machine runs another version of Aftermath.", "Update Aftermath on both machines.");
    case "removed":
      return failed("aftermath", "This Mac's access was removed on the machine.", "Connect again (or pair again for a Mac).");
    case "host-signed-out":
      return failed("aftermath", "The machine signed out of the account.", "Sign it in again, then connect again.");
    case "clock-skew":
      return failed("aftermath", "This Mac's clock and the machine's differ by more than 30 seconds.", "Turn on “Set time and date automatically” on both machines.");
    default:
      return failed("aftermath", "Aftermath did not answer on the machine.", "Restart Aftermath on the machine (or its container), then check again.");
  }
};

/** The four stages, in order; after the first failure the rest are skipped. */
export const diagnose = (p: Probes): StageResult[] => {
  const lan = p.network !== "no-route-known" && "route" in p.network && p.network.route === "lan";
  const steps = [() => deviceStage(p, lan), () => networkStage(p), () => hostStage(p), () => aftermathStage(p)];
  const stages: StageResult[] = [];
  const names = ["device", "network", "host", "aftermath"] as const;
  let blocked = false;
  steps.forEach((step, i) => {
    if (blocked) {
      stages.push({ stage: names[i]!, status: "skipped", text: "Not checked: an earlier step failed." });
      return;
    }
    const result = step();
    stages.push(result);
    if (result.status === "failed") blocked = true;
  });
  return stages;
};
