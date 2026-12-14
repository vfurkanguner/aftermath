import { createServer } from "node:net";
import { PAIRING_COPY, PairingPhase } from "@aftermath/contracts";
import { Effect, Schema, Stream } from "effect";
import { expect, test } from "vite-plus/test";
import { listHosts } from "./discovery.js";
import { isLanAddress, judgeLocalNetwork, probe, watchLocalNetwork } from "./local-network.js";
import { isOtherVersion } from "./pairing-host.js";
import { isOwnAddress } from "./pairing-client.js";
import { BAD_REPLY, connectErrorOf, NO_REPLY, phaseOfException, phaseOfOpenFailure, phaseOfRefusal } from "./pairing-errors.js";

/*
 * 2026-12-11 (two Macs on one Wi-Fi): a pairing that failed on this side no longer reads as the
 * other Mac's "isn't accepting pairings"; this Mac never lists itself; same-named Macs are told
 * apart; a denied Local Network permission is recognised.
 */

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`connect ${code} 10.0.20.69:63869`), { code });
const isPhase = Schema.is(PairingPhase);

test("the OS's connect errors map to what the owner is told", () => {
  expect(connectErrorOf(errno("EHOSTUNREACH"))).toEqual({ error: "no-route" });
  expect(connectErrorOf(errno("ENETUNREACH"))).toEqual({ error: "no-route" });
  expect(connectErrorOf(errno("ECONNREFUSED"))).toEqual({ error: "refused" });
  expect(connectErrorOf(errno("ETIMEDOUT"))).toEqual({ error: "timeout" });
  expect(connectErrorOf(errno("ENOTFOUND"))).toEqual({ error: "not-found" });
  expect(connectErrorOf(new Error("Opening handshake has timed out"))).toEqual({ error: "timeout" });
  expect(connectErrorOf(errno("EPROTO"))).toEqual({ error: "other", detail: "EPROTO" });
  expect(connectErrorOf(undefined)).toEqual({ error: "other" });
});

test("a socket that did not open is 'could not reach', never the other Mac's refusal", () => {
  const noRoute = phaseOfOpenFailure({ kind: "error", error: errno("EHOSTUNREACH") });
  expect(noRoute).toEqual({ phase: "failed", reason: "unreachable", error: "no-route" });
  expect(phaseOfOpenFailure({ kind: "error", error: errno("ECONNREFUSED") })).toEqual({ phase: "failed", reason: "unreachable", error: "refused" });
  expect(isPhase(noRoute)).toBe(true);
});

test("an HTTP answer: 401 is the host's closed window, anything else another protocol", () => {
  expect(phaseOfOpenFailure({ kind: "http", status: 401 })).toEqual({ phase: "refused", reason: "closed" });
  expect(phaseOfOpenFailure({ kind: "http", status: 404 })).toEqual({ phase: "failed", reason: "incompatible", detail: "HTTP 404" });
});

test("each refusal of the other Mac is passed on; version is incompatible; an unknown one is named", () => {
  for (const reason of ["denied", "mismatch", "timeout", "busy", "closed", "identity-changed"] as const) {
    expect(phaseOfRefusal(reason)).toEqual({ phase: "refused", reason });
  }
  expect(phaseOfRefusal("identity-changed", "Mac B")).toEqual({ phase: "refused", reason: "identity-changed", hostName: "Mac B" });
  expect(phaseOfRefusal("version")).toEqual({ phase: "failed", reason: "incompatible" });
  const unknown = phaseOfRefusal("quota");
  expect(unknown).toMatchObject({ phase: "failed", reason: "unexpected" });
  expect(unknown.phase === "failed" ? unknown.detail : "").toContain("quota");
});

test("no reply, a bad reply and an exception are this side's failures", () => {
  expect(NO_REPLY).toMatchObject({ phase: "failed", reason: "unexpected" });
  expect(BAD_REPLY).toEqual({ phase: "failed", reason: "incompatible" });
  expect(phaseOfException(new Error("boom"))).toEqual({ phase: "failed", reason: "unexpected", detail: "boom" });
  expect(phaseOfException(new Error("x".repeat(500)))).toMatchObject({ detail: expect.stringMatching(/^x{119}…$/) });
  for (const p of [NO_REPLY, BAD_REPLY, phaseOfException("boom")]) expect(isPhase(p)).toBe(true);
});

test("every failure and connect error has copy; 'could not reach' names Local Network, the firewall and Tailscale", () => {
  for (const reason of ["unreachable", "not-signed-in", "incompatible", "unexpected", "self"] as const) expect(PAIRING_COPY.failed[reason]).not.toBe("");
  for (const error of ["no-route", "refused", "timeout", "not-found", "other"] as const) expect(PAIRING_COPY.connectErrors[error]).not.toBe("");
  expect(PAIRING_COPY.unreachableHelp).toMatch(/Local Network/);
  expect(PAIRING_COPY.unreachableHelp).toMatch(/firewall/);
  expect(PAIRING_COPY.unreachableHelp).toMatch(/client isolation/);
  expect(PAIRING_COPY.unreachableHelp).toMatch(/Tailscale/);
  expect(PAIRING_COPY.failed.unreachable).not.toBe(PAIRING_COPY.refused.closed);
});

test("the host tells a hello of another protocol version apart from junk", () => {
  expect(isOtherVersion({ v: 3 })).toBe(true);
  expect(isOtherVersion({ v: "1" })).toBe(true);
  expect(isOtherVersion({ v: 1 })).toBe(false);
  expect(isOtherVersion({ v: 2 })).toBe(false);
  expect(isOtherVersion({ hello: true })).toBe(false);
  expect(isOtherVersion(undefined)).toBe(false);
});

const browsed = (hostId: string, name: string, target: string, port = 63869) => ({ hostId, name, target, port });

test("discovery never lists this Mac itself", () => {
  const rows = listHosts(
    [
      { host: browsed("self", "Furkan's MacBook Pro (2)", "Furkans-MBP-2.local."), addresses: ["10.0.20.70"] },
      { host: browsed("other", "Furkan's MacBook Pro", "Furkans-MBP.local."), addresses: ["10.0.20.69"] },
    ],
    new Set(),
    "self",
  );
  expect(rows.map((r) => r.hostId)).toEqual(["other"]);
  expect(rows[0]?.hint).toBeUndefined();
});

test("discovery: one row per host id, hosts without an address left out, paired marked; before the first On nothing is hidden", () => {
  const rows = listHosts(
    [
      { host: browsed("a", "A", "a.local."), addresses: ["10.0.0.2"] },
      { host: browsed("a", "A", "a.local."), addresses: ["10.0.0.3"] },
      { host: browsed("b", "B", "b.local."), addresses: [] },
    ],
    new Set(["a"]),
    undefined,
  );
  expect(rows).toEqual([{ hostId: "a", name: "A", addresses: ["10.0.0.2"], port: 63869, paired: true }]);
});

test("Macs with the same name get a hint: their host name, else their address", () => {
  const byTarget = listHosts(
    [
      { host: browsed("a", "Furkan's MacBook Pro", "Furkans-MBP.local."), addresses: ["10.0.20.69"] },
      { host: browsed("b", "Furkan's MacBook Pro", "Furkans-Air.local."), addresses: ["10.0.20.71"] },
      { host: browsed("c", "Studio", "studio.local."), addresses: ["10.0.20.72"] },
    ],
    new Set(),
    undefined,
  );
  expect(byTarget.map((r) => r.hint)).toEqual(["Furkans-MBP", "Furkans-Air", undefined]);
  const byAddress = listHosts(
    [
      { host: browsed("a", "Mac", "same.local.", 1000), addresses: ["127.0.0.1"] },
      { host: browsed("b", "Mac", "same.local.", 2000), addresses: ["127.0.0.1"] },
    ],
    new Set(),
    undefined,
  );
  expect(byAddress.map((r) => r.hint)).toEqual(["127.0.0.1:1000", "127.0.0.1:2000"]);
});

test("Local Network: LAN addresses are the private and link-local IPv4 ranges, never Tailscale", () => {
  for (const yes of ["10.0.20.69", "172.16.0.1", "172.31.255.254", "192.168.1.20", "169.254.3.4"]) expect(isLanAddress(yes)).toBe(true);
  for (const no of ["100.64.0.1", "172.32.0.1", "8.8.8.8", "127.0.0.1", "fe80::1", "10.0.0", "300.1.1.1"]) expect(isLanAddress(no)).toBe(false);
});

test("Local Network: any answer means allowed; 'No route to host' alone means denied", () => {
  expect(judgeLocalNetwork([])).toBe("unknown");
  expect(judgeLocalNetwork(["timeout"])).toBe("unknown");
  expect(judgeLocalNetwork(["no-route"])).toBe("denied");
  expect(judgeLocalNetwork(["no-route", "timeout"])).toBe("denied");
  expect(judgeLocalNetwork(["no-route", "reached"])).toBe("allowed");
  expect(judgeLocalNetwork(["no-route", "refused"])).toBe("allowed");
});

test("the probe: a listener is reached, a closed port is refused", async () => {
  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  expect(await probe("127.0.0.1", port)).toBe("reached");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(await probe("127.0.0.1", port)).toBe("refused");
});

test("Local Network is probed again while watched: a permission turned on shows without the Macs in sight changing", async () => {
  const host = { hostId: "h", name: "Other", addresses: ["192.168.1.20"], port: 5000, paired: false };
  const answers: ("no-route" | "reached")[] = ["no-route", "reached"];
  const watched = watchLocalNetwork(
    Stream.concat(Stream.succeed([host]), Stream.never),
    async () => answers.shift() ?? "reached",
    20,
  );
  expect(await Effect.runPromise(Stream.runCollect(Stream.take(watched, 3)))).toEqual(["unknown", "denied", "allowed"]);
  // A second subscription keeps its own state: it starts from unknown and probes for itself.
  answers.push("no-route");
  expect(await Effect.runPromise(Stream.runCollect(Stream.take(watched, 2)))).toEqual(["unknown", "denied"]);
});

test("this Mac's own address is known before dialing: loopback, its interfaces, its host name", () => {
  const ifaces = {
    en0: [{ address: "10.0.20.70", family: "IPv4" }],
    utun4: [{ address: "100.101.102.103", family: "IPv4" }],
  } as unknown as Parameters<typeof isOwnAddress>[1];
  for (const own of ["127.0.0.1", "localhost", "::1", "10.0.20.70", "100.101.102.103", "Studio.local", "studio"]) {
    expect(isOwnAddress(own, ifaces, "Studio.local"), own).toBe(true);
  }
  for (const other of ["10.0.20.71", "100.64.0.9", "Other.local"]) expect(isOwnAddress(other, ifaces, "Studio.local"), other).toBe(false);
});
