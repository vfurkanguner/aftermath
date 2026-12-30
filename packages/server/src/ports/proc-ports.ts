import { readdir, readFile, readlink } from "node:fs/promises";
import type { LsofListen } from "./lsof.js";

/*
 * The listening TCP ports of a Linux host, read from `/proc` (its image has no lsof). An agent's Bash
 * runs in a sandbox with a network of its own, so its dev server is on no port of the host's: every
 * network this user's processes are in is read, and each socket says which one it is in.
 */

const LISTEN_STATE = "0A";

export interface ProcListen extends LsofListen {
  /** The network namespace it listens in (`net:[4026531840]`). */
  readonly net: string;
}
export interface ProcSnapshot {
  readonly listens: ReadonlyArray<ProcListen>;
  readonly cwds: ReadonlyMap<number, string>;
  /** This process's own network. */
  readonly own: string;
}

/** `0100007F:1435` → `127.0.0.1:5173`; IPv6 comes as four little-endian words. */
const addressOf = (hex: string): { readonly address: string; readonly port: number } | null => {
  const [ip, p] = hex.split(":");
  if (ip === undefined || p === undefined) return null;
  const port = Number.parseInt(p, 16);
  if (!(port > 0 && port <= 65_535)) return null;
  const bytes = (word: string) => (word.match(/../g) ?? []).reverse();
  if (ip.length === 8) {
    const v4 = bytes(ip).map((b) => Number.parseInt(b, 16)).join(".");
    return { address: `${v4 === "0.0.0.0" ? "*" : v4}:${port}`, port };
  }
  const v6 = (ip.match(/.{8}/g) ?? []).flatMap(bytes).join("");
  if (/^0+$/.test(v6)) return { address: `*:${port}`, port };
  if (/^0+1$/.test(v6)) return { address: `[::1]:${port}`, port };
  return { address: `[${(v6.match(/.{4}/g) ?? []).join(":")}]:${port}`, port };
};

/** A `/proc/<pid>/net/tcp{,6}` table's listening sockets, by inode. */
export const parseProcNet = (table: string): Map<string, { readonly address: string; readonly port: number }> => {
  const out = new Map<string, { address: string; port: number }>();
  for (const line of table.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f[3] !== LISTEN_STATE || f[1] === undefined || f[9] === undefined) continue;
    const at = addressOf(f[1]);
    if (at !== null) out.set(f[9], at);
  }
  return out;
};

const text = (path: string) => readFile(path, "utf8").catch(() => "");
const link = (path: string) => readlink(path).catch(() => null);

export const readProcPorts = async (root = "/proc"): Promise<ProcSnapshot> => {
  const pids = (await readdir(root).catch(() => [] as string[])).filter((n) => /^\d+$/.test(n));
  const own = (await link(`${root}/self/ns/net`)) ?? "";
  // Another user's process shows no namespace, and none of its sockets.
  const nets = new Map<string, number[]>();
  for (const pid of pids) {
    const net = await link(`${root}/${pid}/ns/net`);
    if (net !== null) nets.set(net, [...(nets.get(net) ?? []), Number(pid)]);
  }
  const listens: ProcListen[] = [];
  const cwds = new Map<number, string>();
  for (const [net, members] of nets) {
    const sockets = new Map<string, { address: string; port: number }>();
    // Any of its processes reads the whole network's table; one may just have ended.
    for (const pid of members) {
      const tables = await Promise.all([text(`${root}/${pid}/net/tcp`), text(`${root}/${pid}/net/tcp6`)]);
      if (tables[0] === "" && tables[1] === "") continue;
      for (const t of tables) for (const [inode, at] of parseProcNet(t)) sockets.set(inode, at);
      break;
    }
    if (sockets.size === 0) continue;
    for (const pid of members) {
      const fds = await readdir(`${root}/${pid}/fd`).catch(() => [] as string[]);
      const held = new Set<string>();
      for (const target of await Promise.all(fds.map((fd) => link(`${root}/${pid}/fd/${fd}`)))) {
        const inode = target === null ? null : /^socket:\[(\d+)\]$/.exec(target)?.[1];
        if (inode != null && sockets.has(inode)) held.add(inode);
      }
      if (held.size === 0) continue;
      const process = (await text(`${root}/${pid}/comm`)).trim();
      const cwd = await link(`${root}/${pid}/cwd`);
      if (cwd !== null) cwds.set(pid, cwd);
      for (const inode of held) listens.push({ pid, process, net, ...sockets.get(inode)! });
    }
  }
  return { listens, cwds, own };
};
