import type { Machine } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { ago, machineSubtitle, primaryAction, routeText, stateTone } from "./machine-words";

const base: Machine = {
  id: "abc",
  kind: "server",
  name: "build-box",
  state: "unknown",
  route: null,
  routes: ["direct"],
  notices: [],
  problem: null,
  lastSeenAt: null,
  connected: true,
};
const NOW = Date.parse("2026-12-12T12:00:00Z");

describe("machine words", () => {
  it("tones follow the state, neutral when nobody knows", () => {
    expect(stateTone("working")).toBe("running");
    expect(stateTone("waiting")).toBe("warning");
    expect(stateTone("done")).toBe("success");
    expect(stateTone("offline")).toBe("danger");
    expect(stateTone("unknown")).toBe("neutral");
    expect(stateTone("asleep")).toBe("neutral");
  });

  it("the route chip names the route in use, or says it is not connected", () => {
    expect(routeText({ ...base, route: "direct" })).toBe("Direct · Noise");
    expect(routeText({ ...base, route: "tailnet" })).toBe("Tailscale");
    expect(routeText(base)).toBe("Not connected");
  });

  it("the subtitle says never reached, last seen, a problem, asleep, or not connected yet", () => {
    expect(machineSubtitle(base, NOW)).toBe("Own server · Never reached from here");
    expect(machineSubtitle({ ...base, lastSeenAt: "2026-12-12T09:00:00Z" }, NOW)).toBe("Own server · Last seen 3 h ago");
    expect(machineSubtitle({ ...base, problem: "identity-changed" }, NOW)).toBe("Own server · Its identity changed");
    expect(machineSubtitle({ ...base, kind: "cloud", state: "asleep" }, NOW)).toBe("Cloud host · Asleep to save cost. Opening it wakes it.");
    expect(machineSubtitle({ ...base, connected: false }, NOW)).toContain("not connected from this Mac yet");
    expect(machineSubtitle({ ...base, route: "lan", kind: "mac" }, NOW)).toBe("Mac");
  });

  it("ago reads like a person", () => {
    expect(ago("2026-12-12T11:59:30Z", NOW)).toBe("just now");
    expect(ago("2026-12-12T11:55:00Z", NOW)).toBe("5 min ago");
    expect(ago("2026-12-11T12:00:00Z", NOW)).toBe("1 day ago");
    expect(ago("2026-12-09T12:00:00Z", NOW)).toBe("3 days ago");
  });

  it("the row's action: open a connected machine, connect a directory one, pair a Mac", () => {
    expect(primaryAction({ ...base, kind: "this-mac" })).toBeNull();
    expect(primaryAction(base)).toBe("open");
    expect(primaryAction({ ...base, connected: false })).toBe("connect");
    expect(primaryAction({ ...base, kind: "mac", connected: false })).toBe("pair");
  });
});
