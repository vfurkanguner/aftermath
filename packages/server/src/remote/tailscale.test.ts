import type { NetworkInterfaceInfo } from "node:os";
import { TAILSCALE_WHOIS_TTL_MS } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { isTailnetAddress, makeTailscale, parseStatus, parseWhois, routeKindOf, scanTailnet, TAILSCALE_CLI_CANDIDATES } from "./tailscale.js";

/** Tailscale spec: detection from interfaces, the optional CLI, and the silent same-user check. */

const iface = (address: string, family: "IPv4" | "IPv6", internal = false): NetworkInterfaceInfo =>
  ({ address, family, internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null, ...(family === "IPv6" ? { scopeid: 0 } : {}) }) as NetworkInterfaceInfo;

test("Tailscale's ranges: 100.64.0.0/10 and fd7a:115c:a1e0::/48, nothing around them", () => {
  for (const yes of ["100.64.0.1", "100.100.100.100", "100.127.255.254", "::ffff:100.101.2.3", "fd7a:115c:a1e0::1", "fd7a:115c:a1e0:ab12:4843:cd96:6258:b240", "FD7A:115C:A1E0::5"])
    expect(isTailnetAddress(yes), yes).toBe(true);
  for (const no of ["100.63.255.255", "100.128.0.1", "10.0.0.1", "192.168.1.20", "127.0.0.1", "fd7a:115c:a1e1::1", "fe80::1", "fd7a::1", "mac.local", "", "100.64.0"])
    expect(isTailnetAddress(no), no).toBe(false);
});

test("a route's kind: a tailnet literal or a MagicDNS name is tailnet, anything else lan", () => {
  expect(routeKindOf("100.101.102.103")).toBe("tailnet");
  expect(routeKindOf("studio.tail1234.ts.net")).toBe("tailnet");
  expect(routeKindOf("studio.tail1234.ts.net.")).toBe("tailnet");
  expect(routeKindOf("fd7a:115c:a1e0::9")).toBe("tailnet");
  expect(routeKindOf("192.168.1.20")).toBe("lan");
  expect(routeKindOf("studio.local")).toBe("lan");
  expect(routeKindOf("ts.net.example.com")).toBe("lan");
});

test("the interface scan keeps tailnet addresses only, IPv4 first, never loopback", () => {
  const found = scanTailnet({
    en0: [iface("192.168.1.20", "IPv4"), iface("fe80::1", "IPv6")],
    utun4: [iface("fd7a:115c:a1e0::42", "IPv6"), iface("100.90.1.2", "IPv4")],
    lo0: [iface("127.0.0.1", "IPv4", true), iface("100.64.0.9", "IPv4", true)],
  });
  expect(found).toEqual(["100.90.1.2", "fd7a:115c:a1e0::42"]);
  expect(scanTailnet({ en0: [iface("10.0.0.2", "IPv4")] })).toEqual([]);
});

test("status and whois answers are read for the MagicDNS name and the users, anything else is no answer", () => {
  expect(parseStatus(JSON.stringify({ Self: { DNSName: "studio.tail1234.ts.net.", UserID: 12345 } }))).toEqual({ dnsName: "studio.tail1234.ts.net", userId: "12345" });
  expect(parseStatus(JSON.stringify({ Self: { DNSName: "", UserID: 0 } }))).toEqual({ dnsName: null, userId: null });
  expect(parseStatus("not json")).toBeUndefined();
  expect(parseStatus(JSON.stringify({ BackendState: "Stopped" }))).toBeUndefined();
  expect(parseWhois(JSON.stringify({ Node: {}, UserProfile: { ID: 12345, LoginName: "owner@example.com" } }))).toBe("12345");
  expect(parseWhois(JSON.stringify({ Node: {} }))).toBeUndefined();
  expect(parseWhois("")).toBeUndefined();
});

const fakeCli = (answers: { status?: string; whois?: Record<string, string> }) => {
  const calls: string[][] = [];
  const run = (binary: string, args: readonly string[]): Promise<string> => {
    calls.push([binary, ...args]);
    if (args[0] === "status") return answers.status === undefined ? Promise.reject(new Error("down")) : Promise.resolve(answers.status);
    const answer = answers.whois?.[args[2]!];
    return answer === undefined ? Promise.reject(new Error("no peer")) : Promise.resolve(answer);
  };
  return { calls, run };
};
const STATUS = JSON.stringify({ Self: { DNSName: "studio.tail1234.ts.net.", UserID: 7 } });
const owner = (id: number) => JSON.stringify({ UserProfile: { ID: id } });

test("same user, another user, and no answer (which the caller refuses while the check is on)", async () => {
  const cli = fakeCli({ status: STATUS, whois: { "100.70.0.1": owner(7), "100.70.0.2": owner(8) } });
  const ts = makeTailscale({ e2e: false, run: cli.run, exists: (p) => p === TAILSCALE_CLI_CANDIDATES[1], interfaces: () => ({}) });
  expect(await ts.sameUser("100.70.0.1")).toBe("same");
  expect(await ts.sameUser("::ffff:100.70.0.2")).toBe("other");
  expect(await ts.sameUser("100.70.0.3")).toBe("unknown");
  expect(cli.calls.every((c) => c[0] === TAILSCALE_CLI_CANDIDATES[1])).toBe(true);
});

test("no CLI at all: the scan still works, every same-user question is unknown", async () => {
  const ts = makeTailscale({ e2e: false, exists: () => false, interfaces: () => ({ utun1: [iface("100.80.0.1", "IPv4")] }) });
  expect(ts.addresses()).toEqual(["100.80.0.1"]);
  expect(ts.isLocalTailnet("100.80.0.1")).toBe(true);
  expect(ts.isLocalTailnet("192.168.1.20")).toBe(false);
  expect(await ts.status()).toBeUndefined();
  expect(await ts.sameUser("100.70.0.1")).toBe("unknown");
});

test("a tagged node (no user) has nobody of the same user", async () => {
  const cli = fakeCli({ status: JSON.stringify({ Self: { DNSName: "vps.ts.net.", UserID: 0 } }), whois: { "100.70.0.1": owner(7) } });
  const ts = makeTailscale({ e2e: false, run: cli.run, exists: () => true, interfaces: () => ({}) });
  expect(await ts.sameUser("100.70.0.1")).toBe("other");
});

test("answers are reused per peer for the TTL; a failed lookup is asked again", async () => {
  let t = 1_000;
  const answers: { status?: string; whois: Record<string, string> } = { status: STATUS, whois: { "100.70.0.1": owner(7) } };
  const cli = fakeCli(answers);
  const ts = makeTailscale({ e2e: false, run: cli.run, exists: () => true, interfaces: () => ({}), now: () => t });
  await Promise.all([ts.sameUser("100.70.0.1"), ts.sameUser("100.70.0.1"), ts.sameUser("100.70.0.1")]);
  expect(cli.calls.filter((c) => c[1] === "whois")).toHaveLength(1);
  expect(cli.calls.filter((c) => c[1] === "status")).toHaveLength(1);
  // The peer changes hands within the TTL: the cached answer stands until it expires.
  answers.whois["100.70.0.1"] = owner(9);
  expect(await ts.sameUser("100.70.0.1")).toBe("same");
  t += TAILSCALE_WHOIS_TTL_MS;
  expect(await ts.sameUser("100.70.0.1")).toBe("other");
  // A failure is not cached.
  expect(await ts.sameUser("100.70.0.5")).toBe("unknown");
  answers.whois["100.70.0.5"] = owner(7);
  expect(await ts.sameUser("100.70.0.5")).toBe("same");
});

test("E2E: the test interface replaces the scan, the test CLI the candidates, and nothing real is used", async () => {
  const realScan = () => ({ utun1: [iface("100.80.0.1", "IPv4")] });
  const e2eNoSwitches = makeTailscale({ e2e: true, exists: () => true, interfaces: realScan, run: () => Promise.reject(new Error("real CLI used")) });
  expect(e2eNoSwitches.addresses()).toEqual([]);
  expect(e2eNoSwitches.isLocalTailnet("100.80.0.1")).toBe(false);
  expect(await e2eNoSwitches.status()).toBeUndefined();

  const cli = fakeCli({ status: STATUS, whois: { "127.0.0.1": owner(7) } });
  const e2e = makeTailscale({ e2e: true, testIface: "127.0.0.1", testCli: "/tmp/fake-tailscale", exists: (p) => p === "/tmp/fake-tailscale", interfaces: realScan, run: cli.run });
  expect(e2e.addresses()).toEqual(["127.0.0.1"]);
  expect(e2e.isLocalTailnet("127.0.0.1")).toBe(true);
  expect(e2e.isLocalTailnet("100.80.0.1")).toBe(false);
  expect(await e2e.sameUser("127.0.0.1")).toBe("same");
  expect(cli.calls.every((c) => c[0] === "/tmp/fake-tailscale")).toBe(true);
});
