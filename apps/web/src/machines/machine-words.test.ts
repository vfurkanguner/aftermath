import type { Machine } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { ago, canRemoveCloud, limitText, parseLimit, usageTotals, cloudFailureText, limitNotices, machineSubtitle, primaryAction, routeText, stateBadge, stateTone } from "./machine-words";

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
    // AFT-546: a Mac reached through its relay room.
    expect(routeText({ ...base, route: "relay" })).toBe("Relayed · Noise");
    expect(routeText(base)).toBe("Not connected");
  });

  it("the subtitle says never reached, last seen, a problem, asleep, or not connected yet", () => {
    expect(machineSubtitle(base, NOW)).toBe("Own server · Never reached from here");
    expect(machineSubtitle({ ...base, lastSeenAt: "2026-12-12T09:00:00Z" }, NOW)).toBe("Own server · Last seen 3 h ago");
    expect(machineSubtitle({ ...base, problem: "identity-changed" }, NOW)).toBe("Own server · Its identity changed");
    expect(machineSubtitle({ ...base, kind: "cloud", state: "asleep" }, NOW)).toBe("Cloud host · Asleep to save cost. Opening it wakes it (about a minute).");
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

  describe("cloud hosts (Cloud 3)", () => {
    const cloud = (state: NonNullable<Machine["cloud"]>["state"], detail: string | null = null): Machine => ({
      ...base,
      kind: "cloud",
      state: state === "running" ? "done" : "asleep",
      cloud: { state, detail, limitsReached: [] },
    });

    it("a sleeping host offers Wake, a failed wake Try again; waking or failed hosts are never opened", () => {
      expect(primaryAction(cloud("asleep"))).toBe("wake");
      expect(primaryAction({ ...cloud("asleep"), connected: false })).toBe("wake");
      expect(primaryAction(cloud("wake_failed", "start refused"))).toBe("retry");
      expect(primaryAction(cloud("waking"))).toBeNull();
      expect(primaryAction(cloud("failed"))).toBeNull();
      expect(primaryAction(cloud("running"))).toBe("open");
    });

    it("the badge names the lifecycle between states; the subtitle says why a wake failed", () => {
      expect(stateBadge(cloud("waking"))).toEqual({ text: "Waking — about a minute", tone: "running" });
      expect(stateBadge(cloud("wake_failed"))).toEqual({ text: "Didn't wake", tone: "danger" });
      expect(stateBadge(cloud("asleep"))).toEqual({ text: "Asleep", tone: "neutral" });
      expect(stateBadge(cloud("running"))).toEqual({ text: "Done", tone: "success" });
      expect(machineSubtitle(cloud("wake_failed", "start refused by the provider."), NOW)).toBe("Cloud host · It didn't wake: start refused by the provider.");
      expect(machineSubtitle({ ...cloud("asleep"), connected: false }, NOW)).toBe("Cloud host · Asleep to save cost. Opening it wakes it (about a minute).");
      expect(machineSubtitle(cloud("waking"), NOW)).toBe("Cloud host · Waking — about a minute");
    });

    it("a reached spend limit is a clear notice: who it covers, how much, until when", () => {
      const m: Machine = {
        ...cloud("running"),
        cloud: {
          state: "running",
          detail: null,
          limitsReached: [
            { accountId: null, period: "daily", limitUsd: 10, spentUsd: 10.5, resetsAt: Date.UTC(2026, 11, 13) / 1000 },
            { accountId: "acct-bob", period: "weekly", limitUsd: 2, spentUsd: 2, resetsAt: Date.UTC(2026, 11, 14) / 1000 },
          ],
        },
      };
      const [all, member] = limitNotices(m);
      expect(all).toMatch(/^Spend limit reached \(today: \$10\.50 of \$10\.00\)\. New runs wait until .+\.$/);
      expect(member).toMatch(/^A member's spend limit is reached \(this week\)\. Their new runs wait until .+\.$/);
      expect(limitNotices(base)).toEqual([]);
    });
  });

  it("cloud host create/remove words: the control plane's reason, or what to do", () => {
    expect(cloudFailureText({ reason: "refused", message: "At most 3 cloud hosts." })).toBe("It wasn't created: At most 3 cloud hosts.");
    expect(cloudFailureText({ reason: "not-signed-in", message: "" })).toBe("Sign in on this Mac first: cloud hosts belong to your account.");
    expect(cloudFailureText({ reason: "provider", message: "" })).toBe("It wasn't created: the account server did not say why");
    expect(canRemoveCloud({ ...base, kind: "cloud", cloud: { state: "asleep", detail: null, limitsReached: [] } })).toBe(true);
    expect(canRemoveCloud({ ...base, kind: "cloud", cloud: { state: "removing", detail: null, limitsReached: [] } })).toBe(false);
    expect(canRemoveCloud(base)).toBe(false);
    expect(cloudFailureText({ reason: "provider", message: "Not removed yet: Hetzner Cloud did not answer. Try again." }, "remove")).toBe(
      "It wasn't removed: Not removed yet: Hetzner Cloud did not answer. Try again.",
    );
  });

  it("cloud usage reads as hours, disk GB-hours and dollars; limits parse leniently and refuse nonsense", () => {
    const usage = {
      from: "2026-12-01",
      to: "2026-12-12",
      total: { hours: 1.5, asleepHours: 20, storageGbHours: 800, usd: 2.5 },
      hosts: [],
      members: [],
      models: [],
      limits: [{ accountId: null, period: "daily" as const, limitUsd: 10, spentUsd: 10.25, resetsAt: 1, reached: true }],
    };
    expect(usageTotals(usage).map((t) => t.value)).toEqual(["1.50 h", "20 h", "800 GB·h", "$2.50"]);
    expect(limitText(usage.limits[0]!)).toBe("$10.25 of $10.00 · Reached");
    expect(parseLimit("")).toBeNull();
    expect(parseLimit(" $12.345 ")).toBe(12.35);
    expect(parseLimit("-1")).toBeUndefined();
    expect(parseLimit("ten")).toBeUndefined();
  });
});
