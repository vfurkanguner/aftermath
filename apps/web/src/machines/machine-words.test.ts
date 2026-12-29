import type { CloudBilling, CloudPackage, Machine } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { ago, checksItself, metersOf, specsLine, stageTitle, canRemoveCloud, canSleepCloud, parseLimit, autoAddLine, cloudFailureText, daysFor, hoursADay, hoursLeftText, money, packageLine, reachedLimit, limitNotices, machineSubtitle, primaryAction, routeText, stateBadge, stateTone } from "./machine-words";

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
    expect(machineSubtitle({ ...base, lastSeenAt: "2026-12-12T09:00:00Z" }, NOW)).toBe("Last seen 3 hours ago");
    expect(machineSubtitle({ ...base, problem: "identity-changed" }, NOW)).toBe("Own server · Its identity changed");
    expect(machineSubtitle({ ...base, kind: "mac", state: "asleep" }, NOW)).toBe("Mac · Asleep to save cost. Opening it wakes it (about a minute).");
    expect(machineSubtitle({ ...base, connected: false }, NOW)).toContain("not connected from this Mac yet");
    expect(machineSubtitle({ ...base, route: "lan", kind: "mac" }, NOW)).toBe("Mac");
  });

  it("ago reads like a person", () => {
    expect(ago("2026-12-12T11:59:30Z", NOW)).toBe("just now");
    expect(ago("2026-12-12T11:55:00Z", NOW)).toBe("5 minutes ago");
    expect(ago("2026-12-11T12:00:00Z", NOW)).toBe("yesterday");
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

    it("a running host this Mac let go of is online, never unknown; one being dialed is connecting", () => {
      const running: Machine = { ...cloud("running"), state: "unknown", lastSeenAt: "2026-12-12T09:00:00Z" };
      expect(stateBadge(running).text).toBe("Online");
      expect(machineSubtitle(running, NOW)).toBe("Cloud host");
      expect(stateBadge({ ...running, connecting: true })).toEqual({ text: "Connecting…", tone: "info", icon: "spinner", motion: "spin" });
      expect(stateBadge({ ...running, problem: "identity-changed" }).text).toBe("Unknown");
      expect(stateBadge({ ...base, state: "unknown", connecting: true }).text).toBe("Connecting…");
    });

    it("a sleeping host offers Wake, a failed wake Try again; waking or failed hosts are never opened", () => {
      expect(primaryAction(cloud("asleep"))).toBe("wake");
      expect(primaryAction({ ...cloud("asleep"), connected: false })).toBe("wake");
      expect(primaryAction(cloud("wake_failed", "start refused"))).toBe("retry");
      expect(primaryAction(cloud("waking"))).toBeNull();
      expect(primaryAction(cloud("failed"))).toBeNull();
      expect(primaryAction(cloud("running"))).toBe("open");
    });

    it("nothing wakes a host without hours or a package: its notice says what does", () => {
      expect(primaryAction({ ...cloud("asleep"), cloud: { state: "asleep", detail: null, limitsReached: [], held: "hours" } })).toBeNull();
      expect(primaryAction({ ...cloud("asleep"), cloud: { state: "asleep", detail: null, limitsReached: [], held: "package" } })).toBeNull();
    });

    it("the badge says each state with its own icon: the first start apart from a wake", () => {
      expect(stateBadge(cloud("waking"))).toEqual({ text: "Starting", tone: "info", icon: "spinner", motion: "spin" });
      expect(stateBadge({ ...cloud("waking"), lastSeenAt: "2026-12-12T09:00:00Z" })).toEqual({ text: "Waking", tone: "info", icon: "wake", motion: "rise" });
      expect(stateBadge(cloud("wake_failed"))).toEqual({ text: "Didn’t wake", tone: "danger", icon: "error" });
      expect(stateBadge(cloud("failed"))).toEqual({ text: "Not created", tone: "danger", icon: "failed" });
      expect(stateBadge(cloud("removing"))).toEqual({ text: "Being removed", tone: "neutral", icon: "delete" });
      expect(stateBadge(cloud("asleep"))).toEqual({ text: "Asleep", tone: "neutral", icon: "asleep" });
      expect(stateBadge(cloud("running"))).toEqual({ text: "Online", tone: "success", icon: "success" });
      expect(stateBadge({ ...cloud("asleep"), cloud: { state: "asleep", detail: null, limitsReached: [], held: "hours" } })).toEqual({ text: "No hours left", tone: "warning", icon: "hoursOut" });
      expect(machineSubtitle(cloud("wake_failed", "start refused by the provider."), NOW)).toBe("Cloud host");
      expect(machineSubtitle({ ...cloud("asleep"), connected: false }, NOW)).toBe("Cloud host · Opens in about a minute");
      expect(machineSubtitle(cloud("waking"), NOW)).toBe("Cloud host · Ready in about a minute");
    });

    it("a reached spend limit pauses the runs: the page says how much and until when, a member's its card", () => {
      const m: Machine = {
        ...cloud("running"),
        cloud: {
          state: "running",
          detail: null,
          limitsReached: [
            { accountId: null, period: "monthly", limitUsd: 50, spentUsd: 50.12, resetsAt: Date.UTC(2027, 0, 1, 12) / 1000 },
            { accountId: "acct-bob", period: "weekly", limitUsd: 2, spentUsd: 2, resetsAt: Date.UTC(2026, 11, 14, 12) / 1000 },
          ],
        },
      };
      expect(stateBadge(m)).toEqual({ text: "Runs paused", tone: "warning", icon: "runsPaused" });
      expect(reachedLimit([base, m])).toEqual({ title: "Model spend limit reached: $50.12 of $50", note: "New runs on your cloud hosts wait until January 1." });
      expect(reachedLimit([base])).toBeNull();
      expect(limitNotices(m)).toEqual(["A member’s model spend limit is reached. Their new runs wait until December 14."]);
      expect(limitNotices(base)).toEqual([]);
    });
  });

  it("cloud host create/remove words: the control plane's reason, or what to do", () => {
    expect(cloudFailureText({ reason: "refused", message: "At most 3 cloud hosts." })).toBe("At most 3 cloud hosts.");
    expect(cloudFailureText({ reason: "not-signed-in", message: "" })).toBe("Sign in on this Mac first: cloud hosts belong to your account.");
    expect(cloudFailureText({ reason: "provider", message: "" })).toBe("It didn’t work: the account server did not say why");
    expect(canRemoveCloud({ ...base, kind: "cloud", cloud: { state: "asleep", detail: null, limitsReached: [] } })).toBe(true);
    expect(canRemoveCloud({ ...base, kind: "cloud", cloud: { state: "removing", detail: null, limitsReached: [] } })).toBe(false);
    expect(canRemoveCloud(base)).toBe(false);
    expect(canSleepCloud({ ...base, kind: "cloud", cloud: { state: "running", detail: null, limitsReached: [] } })).toBe(true);
    expect(canSleepCloud({ ...base, kind: "cloud", cloud: { state: "waking", detail: null, limitsReached: [] } })).toBe(false);
    expect(canSleepCloud(base)).toBe(false);
  });

  it("a package reads as its price and what comes next", () => {
    const offer = { monthCents: 2000, hours: 150, agents: 4, addHours: 50, addCents: 500, maxCents: 5500 };
    const billing: CloudBilling = { on: true, canPay: true, hosts: 1, hostsMax: 3, offers: { standard: offer }, autoAdd: true, packages: [] };
    const pack: CloudPackage = { id: "p", size: "standard", purchase: "b", hostId: "h", active: true, pastDue: false, renewsAt: Date.UTC(2027, 0, 14, 12) / 1000, cancels: false, nextSize: null, hoursLeft: 111.2, free: false, adds: [], autoAdd: true, cardLast4: null, cardRefused: false, paying: null };
    expect(packageLine(billing, pack)).toBe("Standard package, $20 a month. Renews January 14.");
    expect(packageLine({ ...billing, teamName: "Acme" }, { ...pack, cancels: true })).toBe("Standard package, $20 a month, paid by Acme. Ends January 14.");
    expect(packageLine(billing, { ...pack, nextSize: "large" })).toContain("Becomes Large on January 14.");
    expect(packageLine(billing, { ...pack, active: false })).toContain("It ended.");
    expect([hoursLeftText(111.2), hoursLeftText(0.4), hoursLeftText(0)]).toEqual(["112 hours left", "1 hour left", "0 hours left"]);
    expect(autoAddLine("{hours} hours for {price}. Never more than {max} a month in all.", offer)).toBe("50 hours for $5. Never more than $55 a month in all.");
    expect([hoursADay(offer), daysFor(50, offer), daysFor(200, offer)]).toEqual([5, 10, 40]);
    expect([money(2000), money(17), money(-120), money(0)]).toEqual(["$20", "$0.17", "-$1.20", "$0"]);
  });

  it("limits parse leniently and refuse nonsense", () => {
    expect(parseLimit("")).toBeNull();
    expect(parseLimit(" $12.345 ")).toBe(12.35);
    expect(parseLimit("-1")).toBeUndefined();
    expect(parseLimit("ten")).toBeUndefined();
  });
});

describe("a machine's card", () => {
  const GB = 1024 ** 3;
  const m = (over: Partial<Machine>): Machine => ({ id: "h", kind: "mac", name: "Studio", state: "offline", route: null, routes: [], notices: [], problem: null, lastSeenAt: "2026-12-12T09:00:00Z", connected: true, ...over });

  it("checks itself only when a machine used before does not answer, never a cloud host", () => {
    expect(checksItself(m({}))).toBe(true);
    expect(checksItself(m({ kind: "server" }))).toBe(true);
    expect(checksItself(m({ kind: "cloud" }))).toBe(false);
    expect(checksItself(m({ route: "lan" }))).toBe(false);
    expect(checksItself(m({ connected: false }))).toBe(false);
    expect(checksItself(m({ lastSeenAt: null }))).toBe(false);
  });

  it("says each step as a sentence; a cloud host's failed one in the check's words", () => {
    expect(stageTitle({ stage: "host", status: "ok", text: "proved" }, m({}))).toBe("Studio answers");
    expect(stageTitle({ stage: "host", status: "failed", text: "No handshake.", fix: "Restart it." }, m({}))).toBe("Studio doesn't answer");
    expect(stageTitle({ stage: "network", status: "failed", text: "It is asleep.", fix: "Wake it." }, m({ kind: "cloud" }))).toBe("It is asleep.");
  });

  it("shows memory, processor and test slots, and says when memory is almost full", () => {
    const [memory, cpu, slots] = metersOf({ memTotal: 24 * GB, memFree: 0.48 * GB, load1: 19.8, cores: 10 } as never, { total: 3, free: 3 });
    expect(memory).toMatchObject({ value: "98%", high: true, note: "Almost full" });
    expect(cpu).toMatchObject({ value: "Busy", share: 1, note: "Load 19.8 on 10 cores" });
    expect(slots).toMatchObject({ value: "0 of 3", note: "All free" });
    expect(metersOf({ memTotal: 24 * GB, memFree: 12 * GB, load1: 1, cores: 10 } as never, null).map((x) => x.note)).toEqual(["12.0 GB free", "Load 1.0 on 10 cores"]);
  });

  it("names what a machine is in one short line", () => {
    expect(specsLine({ cores: 10, memTotal: 24 * GB, os: "darwin", osVersion: "macOS 26.5", xcode: "26.5" } as never)).toBe("10 cores · 24 GB · macOS 26.5 · Xcode 26.5");
    expect(specsLine({ cores: 8, memTotal: 16 * GB, os: "linux", osVersion: null, xcode: null } as never)).toBe("8 cores · 16 GB · linux");
  });
});
