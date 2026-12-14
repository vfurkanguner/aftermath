import type { RemoteHostState } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { hostStep, macStep, PATH_STEPS, phoneStep, phoneWindowBusy, stepAt, timeLeft, unreachableChecks } from "./add-device-model";

const pairing = (pending: boolean): RemoteHostState["pairing"] => ({
  closesAt: 0,
  connecting: false,
  pending: pending
    ? {
        requestId: "r",
        account: { name: "A", email: null },
        verification: "qr",
        kind: "owner",
        matchedAccountId: null,
        previouslyRevoked: false,
        deviceName: "iPhone",
        code: "123456",
        clientConfirmed: false,
        accounts: [],
      }
    : null,
});
const host = (p: RemoteHostState["pairing"]): RemoteHostState => ({
  on: true,
  hostId: "h",
  hostPub: null,
  port: 1,
  hostName: "Mac",
  reach: "lan-and-tailscale",
  reachFixed: false,
  sameUserCheck: true,
  tailnet: null,
  pairing: p,
  connected: [],
  problem: null,
  notice: null,
});

describe("add a device steps", () => {
  it("names each path's steps in order", () => {
    expect(PATH_STEPS.phone.map((s) => s.id)).toEqual(["open", "scan", "confirm", "done"]);
    expect(PATH_STEPS.mac.map((s) => s.id)).toEqual(["ready", "find", "confirm", "done"]);
    expect(PATH_STEPS.server.map((s) => s.id)).toEqual(["link", "connect", "done"]);
    expect(PATH_STEPS.host.map((s) => s.id)).toEqual(["open", "connect", "confirm", "done"]);
  });

  it("marks every step before the current one done", () => {
    expect(stepAt("mac", "confirm")).toEqual({ current: "confirm", done: ["ready", "find"] });
    expect(stepAt("phone", "open")).toEqual({ current: "open", done: [] });
  });

  it("follows a Mac pairing's phases", () => {
    expect(macStep(false, false, null).current).toBe("ready");
    expect(macStep(false, true, null).current).toBe("find");
    expect(macStep(true, true, "connecting").current).toBe("find");
    expect(macStep(true, true, "code").current).toBe("confirm");
    expect(macStep(true, true, "confirmed").current).toBe("confirm");
    expect(macStep(true, true, "paired")).toEqual({ current: "done", done: ["ready", "find", "confirm", "done"] });
    // A failure stays on the step where the Mac is picked (with its fixes and Try again).
    expect(macStep(true, true, "failed").current).toBe("find");
  });

  it("follows a phone pairing from the host's window", () => {
    expect(phoneStep(false, host(pairing(false)), false).current).toBe("open");
    expect(phoneStep(true, host(pairing(false)), false).current).toBe("scan");
    expect(phoneStep(true, host(null), true).current).toBe("done");
  });

  it("moves to Confirm only for a phone's request, and treats another device's window as busy", () => {
    const phoneWindow = (pending: "phone" | "mac" | null): RemoteHostState["pairing"] => {
      const p = pairing(pending !== null)!;
      return {
        ...p,
        phoneUrl: "aftermath://pair?t=x",
        pending: p.pending === null ? null : pending === "phone" ? { ...p.pending, deviceKind: "phone" } : p.pending,
      };
    };
    // A Mac that reached the phone window: its code is not the phone's, and the window is busy.
    expect(phoneStep(true, host(phoneWindow("mac")), false).current).toBe("scan");
    expect(phoneWindowBusy(host(phoneWindow("mac")))).toBe(true);
    // The phone's own request.
    expect(phoneStep(true, host(phoneWindow("phone")), false).current).toBe("confirm");
    expect(phoneWindowBusy(host(phoneWindow("phone")))).toBe(false);
    expect(phoneWindowBusy(host(phoneWindow(null)))).toBe(false);
    // A "Pair a device" window (no phone code) is busy whoever opened it; no window is not.
    expect(phoneWindowBusy(host(pairing(false)))).toBe(true);
    expect(phoneWindowBusy(host(null))).toBe(false);
  });

  it("shows the host's own window at the same steps", () => {
    expect(hostStep(null).current).toBe("open");
    expect(hostStep(pairing(false))).toEqual({ current: "connect", done: ["open"] });
    expect(hostStep(pairing(true))).toEqual({ current: "confirm", done: ["open", "connect"] });
  });
});

describe("unreachable checks", () => {
  it("puts Local Network first for No route to host", () => {
    const checks = unreachableChecks("no-route", "unknown");
    expect(checks[0]).toEqual({ id: "local-network", status: "fail" });
    expect(checks.map((c) => c.id)).toEqual(["local-network", "firewall", "wifi", "remote-on", "tailscale"]);
  });

  it("puts remote access first for a refused connection, Local Network ruled out when allowed", () => {
    const checks = unreachableChecks("refused", "allowed");
    expect(checks[0]).toEqual({ id: "remote-on", status: "fail" });
    expect(checks.find((c) => c.id === "local-network")?.status).toBe("ok");
  });

  it("puts the firewall first for a timeout, and a denied Local Network always fails", () => {
    const checks = unreachableChecks("timeout", "denied");
    expect(checks[0]).toEqual({ id: "firewall", status: "fail" });
    expect(checks.find((c) => c.id === "local-network")?.status).toBe("fail");
  });

  it("always offers every fix", () => {
    for (const error of ["no-route", "refused", "timeout", "not-found", "other"] as const) {
      expect(new Set(unreachableChecks(error, "unknown").map((c) => c.id)).size).toBe(5);
    }
  });
});

describe("prompt helpers", () => {
  it("counts down as m:ss, never below zero", () => {
    expect(timeLeft(125_000, 0)).toBe("2:05");
    expect(timeLeft(0, 5_000)).toBe("0:00");
  });
});
