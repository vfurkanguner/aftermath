import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

/*
 * Which addresses a page on a host may be connected to. Decided on the address itself, after the
 * name is resolved and right before the connection, so no name, redirect or spelling gets past it.
 */

const list = (v4: ReadonlyArray<readonly [string, number]>, v6: ReadonlyArray<readonly [string, number]>): BlockList => {
  const made = new BlockList();
  for (const [net, prefix] of v4) made.addSubnet(net, prefix, "ipv4");
  for (const [net, prefix] of v6) made.addSubnet(net, prefix, "ipv6");
  return made;
};

/** Never: link-local, the clouds' metadata services, multicast, and IPv6 forms that carry an IPv4 address past the check. */
const CLOSED = list(
  [
    ["169.254.0.0", 16],
    ["100.100.100.200", 32],
    ["168.63.129.16", 32],
    ["192.0.0.192", 32],
    ["224.0.0.0", 4],
    ["255.255.255.255", 32],
  ],
  [
    ["fe80::", 10],
    ["fd00:ec2::", 32],
    ["fd20:ce::254", 128],
    ["ff00::", 8],
    ["2001::", 32],
    ["2002::", 16],
    // NAT64 of the loopback, link-local and metadata addresses above.
    ["64:ff9b::7f00:0", 104],
    ["64:ff9b::a9fe:0", 112],
    ["64:ff9b::6464:64c8", 128],
    ["64:ff9b::a83f:8110", 128],
    ["64:ff9b::c000:c0", 128],
    ["64:ff9b:1::", 48],
  ],
);
/** IPv4 inside `::/96`, long dead: closed but for `::` and `::1`, which are loopback below. */
const COMPAT = list([], [["::", 96]]);
/** This machine to itself ("any" connects to loopback). */
const LOOPBACK = list(
  [
    ["127.0.0.0", 8],
    ["0.0.0.0", 8],
  ],
  [
    ["::1", 128],
    ["::", 128],
  ],
);

const inList = (made: BlockList, address: string): boolean => made.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");

const bare = (address: string): string => address.replace(/%.*$/, "");

export const isLoopback = (address: string): boolean => isIP(address) !== 0 && inList(LOOPBACK, address);

/** Whether `address` is this machine's: loopback, or one of its interfaces'. */
const isThisMachine = (address: string): boolean => {
  if (isLoopback(address)) return true;
  const own = new BlockList();
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) own.addAddress(bare(info.address), info.family === "IPv6" ? "ipv6" : "ipv4");
  }
  return inList(own, address);
};

/** Whether a page may be connected to `address:port`; `ownPorts`: this server's own listeners. */
export const addressOpen = (raw: string, port: number, ownPorts: ReadonlySet<number>): boolean => {
  const address = bare(raw);
  if (isIP(address) === 0 || inList(CLOSED, address)) return false;
  if (isIP(address) === 6 && inList(COMPAT, address) && !isLoopback(address)) return false;
  return !(ownPorts.has(port) && isThisMachine(address));
};

/** Private networks, and NAT64 spellings of them. */
const PRIVATE = list(
  [
    ["10.0.0.0", 8],
    ["172.16.0.0", 12],
    ["192.168.0.0", 16],
    ["100.64.0.0", 10],
    ["192.0.0.0", 24],
  ],
  [
    ["fc00::", 7],
    ["fec0::", 10],
    ["64:ff9b::a00:0", 104],
    ["64:ff9b::ac10:0", 108],
    ["64:ff9b::c0a8:0", 112],
    ["64:ff9b::6440:0", 106],
  ],
);
/** What a VPN or a filter on this machine answers names with, for sites it carries itself: no one's network. */
const STAND_IN = list([["198.18.0.0", 15]], []);

/** Whether `raw` is on the public internet: not this machine, nor any network it is on. */
export const addressPublic = (raw: string): boolean => {
  const address = bare(raw);
  if (!addressOpen(address, 0, new Set()) || isLoopback(address) || inList(PRIVATE, address)) return false;
  if (inList(STAND_IN, address)) return true;
  const near = new BlockList();
  for (const infos of Object.values(networkInterfaces())) {
    for (const { cidr } of infos ?? []) {
      const [net, prefix] = (cidr ?? "").split("/");
      if (net === undefined || prefix === undefined) continue;
      // A public address given to this machine alone, or to its whole network.
      near.addSubnet(bare(net), Number(prefix), isIP(bare(net)) === 6 ? "ipv6" : "ipv4");
    }
  }
  return !inList(near, address);
};

/**
 * Every port this process listens on now: the server's own, its direct endpoint, the LAN listener,
 * the filtering proxy itself. Asked of Node, so a listener added later is closed too.
 */
export const listeningPorts = (): ReadonlySet<number> => {
  // Without it nothing would be known to be closed: then no page is loaded at all. It leaves out what is `unref`ed: no listener here is.
  const handles = (process as unknown as { _getActiveHandles: () => ReadonlyArray<unknown> })._getActiveHandles();
  const ports = new Set<number>();
  for (const handle of handles) {
    const address = (handle as { address?: unknown; listening?: unknown } | null)?.address;
    if ((handle as { listening?: unknown }).listening !== true || typeof address !== "function") continue;
    const at = (address as () => unknown).call(handle);
    if (typeof at === "object" && at !== null && typeof (at as { port?: unknown }).port === "number") ports.add((at as { port: number }).port);
  }
  return ports;
};
