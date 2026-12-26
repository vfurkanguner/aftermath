import { describe, expect, it } from "vite-plus/test";
import {
  ALLOWED_HOSTS_MAX,
  allAllowedHosts,
  allowedHostsIssue,
  blockedHostLine,
  blockedHostOf,
  formatAllowedHosts,
  hostAllowed,
  parseAllowedHosts,
  REGISTRY_HOSTS,
} from "./allowed-hosts.js";

const many = (n: number) => Array.from({ length: n }, (_, i) => `h${i}.example.com`);

describe("allowed hosts", () => {
  it("reads hosts apart by commas or whitespace, lower case, once each", () => {
    expect(parseAllowedHosts(" API.example.com,\n*.Example.org  api.example.com ")).toEqual(["api.example.com", "*.example.org"]);
    expect(parseAllowedHosts(formatAllowedHosts(["a.dev", "*.b.dev"]))).toEqual(["a.dev", "*.b.dev"]);
    expect(parseAllowedHosts(" , ")).toEqual([]);
  });

  it.each(["*", "*.com", "https://api.example.com", "api.example.com/x", "api.example.com:443", "a.*.com", "localhost", "-a.com", "a..com", `${"a".repeat(64)}.com`])(
    "refuses %s",
    (host) => {
      expect(allowedHostsIssue(`ok.example.com ${host}`)).toEqual({ kind: "invalid-host", host });
      expect(parseAllowedHosts(host)).toEqual([]);
    },
  );

  it("refuses too many", () => {
    expect(allowedHostsIssue(many(ALLOWED_HOSTS_MAX).join(" "))).toBeNull();
    expect(allowedHostsIssue(many(ALLOWED_HOSTS_MAX + 1).join(" "))).toEqual({ kind: "too-many" });
  });

  it("the registries are hosts themselves, and come after the project's git server", () => {
    expect(allowedHostsIssue(REGISTRY_HOSTS.join(" "))).toBeNull();
    expect(allAllowedHosts({ on: true, builtIn: ["github.com", "pypi.org"], hosts: ["pypi.org", "a.dev"] })).toEqual(["github.com", "pypi.org", "a.dev"]);
  });

  it("matches a host exactly, or under a wildcard (never the bare domain or a look-alike)", () => {
    const list = ["api.example.com", "*.example.org"];
    expect(hostAllowed("api.example.com", list)).toBe(true);
    expect(hostAllowed("x.api.example.com", list)).toBe(false);
    expect(hostAllowed("a.b.example.org", list)).toBe(true);
    expect(hostAllowed("example.org", list)).toBe(false);
    expect(hostAllowed("evilexample.org", list)).toBe(false);
  });

  it("a blocked host's activity line gives its host back; no other line does", () => {
    expect(blockedHostOf(blockedHostLine("evil.example.net"))).toBe("evil.example.net");
    expect(blockedHostOf("Moved to Review")).toBeNull();
    expect(blockedHostOf(blockedHostLine("evil.example.net and more"))).toBeNull();
  });
});
