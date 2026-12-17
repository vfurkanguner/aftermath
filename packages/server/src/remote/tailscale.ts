import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { type RouteKind, TAILSCALE_CLI_TIMEOUT_MS, TAILSCALE_WHOIS_TTL_MS } from "@aftermath/contracts";

/*
 * Tailscale, as the installed client sees it (2026-12-06 spec, "Remote access over Tailscale"). No
 * dependency, no LocalAPI socket, no embedded node: Tailscale is another network path to the same
 * signed LAN app.
 *
 * - The tailnet is detected from the network interfaces: addresses in `100.64.0.0/10` (Tailscale's
 *   IPv4 range) or `fd7a:115c:a1e0::/48` (its IPv6 range).
 * - The CLI is optional (`execFile`, never a shell, bounded): `status --json` gives this node's
 *   MagicDNS name and user; `whois --json <ip>` the user owning a peer. Without it, the interfaces
 *   alone drive reach.
 *
 * E2E: `AFTERMATH_TEST_TAILNET_IFACE` replaces the interface scan with one address (a literal, or a
 * file holding one, so a test can make the tailnet appear and go), and
 * `AFTERMATH_TEST_TAILSCALE_CLI` the CLI. While the test bind is set (`e2e`), the real scan and the
 * real CLI are never used, so no E2E touches a real tailnet.
 */

/** Where the CLI lives, first match wins: the Mac app's bundled binary, Homebrew, a manual install, Linux. */
export const TAILSCALE_CLI_CANDIDATES = [
  "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
  "/opt/homebrew/bin/tailscale",
  "/usr/local/bin/tailscale",
  "/usr/bin/tailscale",
] as const;

/** `status --json` on a large tailnet lists every peer; this is far above any real answer. */
const CLI_MAX_BUFFER = 8 * 1024 * 1024;
const IPV4_MAPPED = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i;
const TS_NET = /\.ts\.net\.?$/i;
/** `100.64.0.0/10`: the first octet is 100 and the second's top two bits are `01`. */
const CGNAT_FIRST = 100;
const CGNAT_SECOND_MASK = 0xc0;
const CGNAT_SECOND_VALUE = 0x40;
/** `fd7a:115c:a1e0::/48`: the first three groups. */
const TAILNET_V6_PREFIX = ["fd7a", "115c", "a1e0"] as const;

const bare = (ip: string): string => ip.replace(IPV4_MAPPED, "").replace(/%.*$/, "");

/** A literal in Tailscale's ranges (IPv4 `100.64.0.0/10`, IPv6 `fd7a:115c:a1e0::/48`); `::ffff:`-mapped IPv4 too. */
export const isTailnetAddress = (raw: string): boolean => {
  const ip = bare(raw);
  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === CGNAT_FIRST && b !== undefined && (b & CGNAT_SECOND_MASK) === CGNAT_SECOND_VALUE;
  }
  if (family === 6) {
    const groups = expandV6(ip);
    return groups !== undefined && TAILNET_V6_PREFIX.every((g, i) => groups[i] === g);
  }
  return false;
};

/** The eight groups of an IPv6 literal, lower case, without leading zeros; undefined if malformed. */
const expandV6 = (ip: string): string[] | undefined => {
  const lower = ip.toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] === "" ? [] : halves[0]!.split(":");
  const tail = halves.length === 2 && halves[1] !== "" ? halves[1]!.split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0) return undefined;
  const all = [...head, ...Array<string>(fill).fill("0"), ...tail];
  return all.length === 8 ? all.map((g) => g.replace(/^0+(?=.)/, "")) : undefined;
};

/** A route's kind from its address: a Tailscale-range literal or a MagicDNS (`*.ts.net`) name is `tailnet`. */
export const routeKindOf = (address: string): Extract<RouteKind, "tailnet" | "lan"> => (isTailnetAddress(address) || TS_NET.test(address) ? "tailnet" : "lan");

/** This Mac's tailnet addresses in `interfaces`, IPv4 first (each once). */
export const scanTailnet = (interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>): string[] => {
  const v4: string[] = [];
  const v6: string[] = [];
  for (const list of Object.values(interfaces)) {
    for (const info of list ?? []) {
      if (info.internal || !isTailnetAddress(info.address)) continue;
      const target = info.family === "IPv4" ? v4 : v6;
      const address = bare(info.address);
      if (!target.includes(address)) target.push(address);
    }
  }
  return [...v4, ...v6];
};

export interface TailscaleStatus {
  /** The MagicDNS name without its trailing dot; null when MagicDNS is off. */
  readonly dnsName: string | null;
  /** This node's owner (Tailscale's numeric user id, as text); null for a tagged node. */
  readonly userId: string | null;
}

/** `tailscale status --json`'s `Self`; undefined when it is not that shape. */
export const parseStatus = (text: string): TailscaleStatus | undefined => {
  try {
    const self = (JSON.parse(text) as { Self?: { DNSName?: unknown; UserID?: unknown } }).Self;
    if (self === undefined || self === null || typeof self !== "object") return undefined;
    const dns = typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "") : "";
    const user = typeof self.UserID === "number" || typeof self.UserID === "string" ? String(self.UserID) : "";
    return { dnsName: dns === "" ? null : dns, userId: user === "" || user === "0" ? null : user };
  } catch {
    return undefined;
  }
};

/** `tailscale whois --json <ip>`'s owner (`UserProfile.ID`, as text); undefined when it is not that shape. */
export const parseWhois = (text: string): string | undefined => {
  try {
    const id = (JSON.parse(text) as { UserProfile?: { ID?: unknown } }).UserProfile?.ID;
    return typeof id === "number" || typeof id === "string" ? String(id) : undefined;
  } catch {
    return undefined;
  }
};

/** The peer's owner compared with this node's: `unknown` when Tailscale could not tell (no CLI, an error). */
export type SameUser = "same" | "other" | "unknown";

export interface TailscaleConfig {
  /** E2E (`AFTERMATH_TEST_TAILNET_IFACE`): the scan returns exactly this address (or the one in this file). */
  readonly testIface?: string | undefined;
  /** E2E (`AFTERMATH_TEST_TAILSCALE_CLI`): the CLI to run. */
  readonly testCli?: string | undefined;
  /** An E2E run (the test bind is set): no real scan, no real CLI. */
  readonly e2e: boolean;
  readonly now?: () => number;
  /** Tests: the interfaces; `os.networkInterfaces` otherwise. */
  readonly interfaces?: () => NodeJS.Dict<NetworkInterfaceInfo[]>;
  /** Tests: runs the CLI; `execFile` otherwise. Rejects on any failure. */
  readonly run?: (binary: string, args: readonly string[]) => Promise<string>;
  /** Tests: whether a candidate exists; `existsSync` otherwise. */
  readonly exists?: (path: string) => boolean;
}

export interface Tailscale {
  /** This Mac's tailnet addresses now (IPv4 first); empty when Tailscale is not up. */
  readonly addresses: () => readonly string[];
  /** Whether `address` (a socket's local address) is one of this Mac's tailnet addresses. */
  readonly isLocalTailnet: (address: string) => boolean;
  /** `status --json`, reused for `TAILSCALE_WHOIS_TTL_MS`; undefined when no CLI answered. */
  readonly status: () => Promise<TailscaleStatus | undefined>;
  /** Whether the peer at `ip` belongs to this node's Tailscale user (`whois`), reused per address. */
  readonly sameUser: (ip: string) => Promise<SameUser>;
}

const runCli = (binary: string, args: readonly string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    execFile(binary, [...args], { timeout: TAILSCALE_CLI_TIMEOUT_MS, maxBuffer: CLI_MAX_BUFFER, windowsHide: true }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout);
    });
  });

interface Cached<A> {
  readonly at: number;
  readonly value: Promise<A>;
}

export const makeTailscale = (config: TailscaleConfig): Tailscale => {
  const now = config.now ?? Date.now;
  const run = config.run ?? runCli;
  const exists = config.exists ?? existsSync;
  const interfaces = config.interfaces ?? networkInterfaces;

  const addresses = (): readonly string[] => {
    if (config.testIface !== undefined) {
      if (isIP(config.testIface) !== 0) return [bare(config.testIface)];
      // A file holding the address, read at every scan: missing or empty is "no tailnet".
      try {
        const text = readFileSync(config.testIface, "utf8").trim();
        return isIP(text) === 0 ? [] : [bare(text)];
      } catch {
        return [];
      }
    }
    if (config.e2e) return [];
    try {
      return scanTailnet(interfaces());
    } catch {
      return [];
    }
  };

  const cli = (): string | undefined => {
    if (config.testCli !== undefined) return exists(config.testCli) ? config.testCli : undefined;
    if (config.e2e) return undefined;
    return TAILSCALE_CLI_CANDIDATES.find((c) => exists(c));
  };

  let statusCache: Cached<TailscaleStatus | undefined> | undefined;
  const status = (): Promise<TailscaleStatus | undefined> => {
    const t = now();
    if (statusCache !== undefined && t - statusCache.at < TAILSCALE_WHOIS_TTL_MS) return statusCache.value;
    const binary = cli();
    const value = binary === undefined ? Promise.resolve(undefined) : run(binary, ["status", "--json"]).then(parseStatus, () => undefined);
    // A failed answer is not kept: the next ask tries again.
    const entry = { at: t, value };
    statusCache = entry;
    void value.then((s) => {
      if (s === undefined && statusCache === entry) statusCache = undefined;
    });
    return value;
  };

  const whoisCache = new Map<string, Cached<string | undefined>>();
  const whois = (ip: string): Promise<string | undefined> => {
    const t = now();
    for (const [key, entry] of whoisCache) if (t - entry.at >= TAILSCALE_WHOIS_TTL_MS) whoisCache.delete(key);
    const hit = whoisCache.get(ip);
    if (hit !== undefined) return hit.value;
    const binary = cli();
    const value = binary === undefined ? Promise.resolve(undefined) : run(binary, ["whois", "--json", ip]).then(parseWhois, () => undefined);
    const entry = { at: t, value };
    whoisCache.set(ip, entry);
    void value.then((owner) => {
      if (owner === undefined && whoisCache.get(ip) === entry) whoisCache.delete(ip);
    });
    return value;
  };

  const sameUser = async (raw: string): Promise<SameUser> => {
    const ip = bare(raw);
    const [self, owner] = await Promise.all([status(), whois(ip)]);
    if (self === undefined || owner === undefined) return "unknown";
    // A tagged node has no user of its own: nobody is "the same user" as it.
    if (self.userId === null) return "other";
    return owner === self.userId ? "same" : "other";
  };

  return {
    addresses,
    isLocalTailnet: (address) => {
      const ip = bare(address);
      return addresses().includes(ip) || (config.testIface === undefined && !config.e2e && isTailnetAddress(ip));
    },
    status,
    sameUser,
  };
};
