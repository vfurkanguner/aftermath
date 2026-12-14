import { ADD_DEVICE_COPY, type ConnectError, type LocalNetworkState, type PairingPhase, type RemoteHostState } from "@aftermath/contracts";

/*
 * UI 14: the one "Add a device" flow as plain data — the paths, their steps, where a pairing stands
 * on them, and the staged checks after a Mac could not be reached. The dialog and the host's own
 * prompt render these; nothing here touches React or the server.
 */

export type DevicePath = "phone" | "mac" | "server";
export const DEVICE_PATHS: readonly DevicePath[] = ["phone", "mac", "server"];

export interface FlowStep {
  readonly id: string;
  readonly label: string;
}

const steps = <K extends string>(labels: Readonly<Record<K, string>>): readonly FlowStep[] =>
  (Object.keys(labels) as K[]).map((id) => ({ id, label: labels[id] }));

export const PATH_STEPS: Readonly<Record<DevicePath | "host", readonly FlowStep[]>> = {
  phone: steps(ADD_DEVICE_COPY.steps.phone),
  mac: steps(ADD_DEVICE_COPY.steps.mac),
  server: steps(ADD_DEVICE_COPY.steps.server),
  host: steps(ADD_DEVICE_COPY.steps.host),
};

/** Where a sequence stands: the current step and the ones gone through (every step before it). */
export interface StepState {
  readonly current: string;
  readonly done: readonly string[];
}

export const stepAt = (path: DevicePath | "host", current: string): StepState => {
  const list = PATH_STEPS[path];
  const index = list.findIndex((s) => s.id === current);
  return { current, done: list.slice(0, Math.max(0, index)).map((s) => s.id) };
};

/** Another Mac: before a target is picked, "ready" or "find"; then the pairing's phase decides. */
export const macStep = (picked: boolean, readySeen: boolean, phase: PairingPhase["phase"] | "error" | null): StepState => {
  if (!picked || phase === null) return stepAt("mac", readySeen ? "find" : "ready");
  if (phase === "code" || phase === "confirmed") return stepAt("mac", "confirm");
  if (phase === "paired") return { current: "done", done: ["ready", "find", "confirm", "done"] };
  return stepAt("mac", "find");
};

/**
 * A phone: "open" until the owner moves on; then "scan" while the window waits, "confirm" once the
 * phone shows its code (a phone's request is pending), "done" once a new phone device was listed.
 * A Mac's request (it can reach a phone window too) never moves these steps.
 */
export const phoneStep = (openSeen: boolean, host: RemoteHostState | null, paired: boolean): StepState => {
  if (paired) return { current: "done", done: ["open", "scan", "confirm", "done"] };
  if (!openSeen) return stepAt("phone", "open");
  if (host?.pairing?.pending?.deviceKind === "phone") return stepAt("phone", "confirm");
  return stepAt("phone", "scan");
};

/**
 * The host's open window is another device's pairing, not this phone's: a window without a phone
 * code ("Pair a device" for a Mac), or a Mac's request pending in the phone window. Decided from the
 * current window alone, whoever opened it.
 */
export const phoneWindowBusy = (host: RemoteHostState | null): boolean => {
  const pairing = host?.pairing ?? null;
  if (pairing === null) return false;
  if (pairing.phoneUrl === undefined) return true;
  return pairing.pending !== null && pairing.pending.deviceKind !== "phone";
};

/** The host's own "Pair a device" window: waiting, a device connecting, the code to confirm. */
export const hostStep = (pairing: RemoteHostState["pairing"]): StepState => {
  if (pairing === null) return stepAt("host", "open");
  if (pairing.pending !== null) return stepAt("host", "confirm");
  return stepAt("host", "connect");
};

/** One staged check after a failed connection: `fail` is the likely cause, `check` still to look at, `ok` ruled out. */
export type CheckId = "local-network" | "remote-on" | "firewall" | "wifi" | "tailscale";
export interface Check {
  readonly id: CheckId;
  readonly status: "ok" | "fail" | "check";
}

/**
 * The checks for an unreachable Mac, most likely cause first. "No route to host" is macOS's Local
 * Network block (2026-12-11); "refused" means nothing listens there (remote access off); a timeout
 * is a firewall or an isolated Wi-Fi. A Local Network known to be allowed is shown as ruled out.
 */
export const unreachableChecks = (error: ConnectError, localNetwork: LocalNetworkState): readonly Check[] => {
  const ln: Check = { id: "local-network", status: localNetwork === "allowed" ? "ok" : localNetwork === "denied" || error === "no-route" ? "fail" : "check" };
  const remoteOn: Check = { id: "remote-on", status: error === "refused" ? "fail" : "check" };
  const firewall: Check = { id: "firewall", status: error === "timeout" ? "fail" : "check" };
  const wifi: Check = { id: "wifi", status: "check" };
  const tailscale: Check = { id: "tailscale", status: "check" };
  if (error === "refused") return [remoteOn, firewall, ln, wifi, tailscale];
  if (error === "timeout") return [firewall, wifi, ln, remoteOn, tailscale];
  return [ln, firewall, wifi, remoteOn, tailscale];
};

const MS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
/** `m:ss` left until `closesAt`. */
export const timeLeft = (closesAt: number, now: number): string => {
  const s = Math.max(0, Math.ceil((closesAt - now) / MS_PER_SECOND));
  return `${Math.floor(s / SECONDS_PER_MINUTE)}:${String(s % SECONDS_PER_MINUTE).padStart(2, "0")}`;
};

/** The window event a finished Mac pairing sends, so "Other Macs" reads its list again. */
export const PAIRED_HOSTS_CHANGED = "aftermath:paired-hosts-changed";
export const announcePairedHostsChanged = (): void => {
  window.dispatchEvent(new Event(PAIRED_HOSTS_CHANGED));
};
