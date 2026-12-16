import { directoryRouteText, parseDirectoryRoute, parseServerPairLink, serverPairLinkText } from "@aftermath/contracts";
import { directoryRoutes } from "../remote/remote-service.js";
import { describe, expect, test } from "vite-plus/test";
import { directConfigOf } from "./direct-config.js";

describe("the direct endpoint's environment", () => {
  test("unset: no endpoint, no problem", () => {
    expect(directConfigOf({})).toEqual({ direct: undefined, problem: undefined });
  });
  test("a port and the public address; kind defaults to an own server", () => {
    const { direct } = directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "box.example.com" });
    expect(direct).toMatchObject({ host: "0.0.0.0", port: 8443, publicAddress: "box.example.com", publicPort: 443, machineKind: "server", tls: undefined, trustProxy: false });
  });
  test("an IPv6 public address with a port, cloud kind, behind a proxy", () => {
    const { direct } = directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "[2001:db8::1]:9443", AFTERMATH_MACHINE_KIND: "cloud", AFTERMATH_DIRECT_TRUST_PROXY: "1" });
    expect(direct).toMatchObject({ publicAddress: "2001:db8::1", publicPort: 9443, machineKind: "cloud", trustProxy: true });
  });
  test("AFTERMATH_DIRECT_HOST binds the endpoint to loopback only (the SSH-tunnelled server)", () => {
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "127.0.0.1:8443", AFTERMATH_DIRECT_HOST: "127.0.0.1" }).direct?.host).toBe("127.0.0.1");
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "x", AFTERMATH_DIRECT_HOST: "10.0.0.5" }).problem).toContain("AFTERMATH_DIRECT_HOST");
  });
  test("wrong values name the variable and leave the endpoint off", () => {
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "99999" }).problem).toContain("AFTERMATH_DIRECT_PORT");
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "8443" }).problem).toContain("AFTERMATH_DIRECT_PUBLIC");
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "x", AFTERMATH_MACHINE_KIND: "vm" }).problem).toContain("AFTERMATH_MACHINE_KIND");
    expect(directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "x", AFTERMATH_DIRECT_TLS_CERT: "relative.pem" }).problem).toContain("TLS");
  });
  test("TLS files are read", () => {
    const { direct } = directConfigOf(
      { AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "x", AFTERMATH_DIRECT_TLS_CERT: "/c.pem", AFTERMATH_DIRECT_TLS_KEY: "/k.pem" },
      (p) => Buffer.from(p),
    );
    expect(direct?.tls).toEqual({ cert: Buffer.from("/c.pem"), key: Buffer.from("/k.pem") });
  });
});

describe("server pair links", () => {
  const link = { hostId: "abcdefghijklmnop", noisePub: Buffer.alloc(32, 3).toString("base64url"), address: "box.example.com", port: 443, code: "ABCD2345" };
  test("round trip, and a pasted code with a dash and spaces", () => {
    expect(parseServerPairLink(serverPairLinkText(link))).toEqual(link);
    expect(parseServerPairLink(`  ${serverPairLinkText({ ...link, address: "2001:db8::1" })}  `)).toEqual({ ...link, address: "2001:db8::1" });
    expect(parseServerPairLink(serverPairLinkText(link).replace("c=ABCD2345", "c=abcd-2345"))).toEqual(link);
  });
  test("anything else is not a pair link", () => {
    expect(parseServerPairLink("aftermath://pair?v=2")).toBeUndefined();
    expect(parseServerPairLink(serverPairLinkText({ ...link, noisePub: "short" }))).toBeUndefined();
    expect(parseServerPairLink(serverPairLinkText({ ...link, code: "SHORT" }))).toBeUndefined();
    expect(parseServerPairLink(serverPairLinkText({ ...link, port: 0 }))).toBeUndefined();
  });
});

describe("a direct host's directory row", () => {
  const lan = () => ["127.0.0.1:52345"];
  test("names the public wss endpoint and its kind, never the loopback LAN listener", () => {
    const { direct } = directConfigOf({ AFTERMATH_DIRECT_PORT: "8443", AFTERMATH_DIRECT_PUBLIC: "box.example.com", AFTERMATH_MACHINE_KIND: "cloud" });
    expect(directoryRoutes(direct, lan)).toEqual(["wss://box.example.com:443/noise?kind=cloud"]);
    expect(directoryRoutes(undefined, lan)).toEqual(["127.0.0.1:52345"]);
  });
  test("parses back; a Mac's host:port is not a direct route", () => {
    expect(parseDirectoryRoute(directoryRouteText({ address: "2001:db8::1", port: 9443, kind: "server" }))).toEqual({ address: "2001:db8::1", port: 9443, kind: "server" });
    expect(parseDirectoryRoute("wss://box.example.com")).toEqual({ address: "box.example.com", port: 443, kind: "server" });
    expect(parseDirectoryRoute("192.168.1.20:52345")).toBeUndefined();
  });
});
