import { readdir, readFile, readlink } from "node:fs/promises";
import type { LsofListen } from "./lsof.js";

/*
 * Linux's own answer to what `ports-service.ts` asks lsof on a Mac (lsof is often not installed):
 * `/proc/net/tcp*` names each listening socket by its inode, and a process's `/proc/<pid>/fd` links
 * say which it holds. Another user's processes cannot be read and are left out, as lsof leaves them.
 */

const LISTEN = "0A";
const V4_CHARS = 8;
const SOCKET = /^socket:\[(\d+)\]$/;

/** The kernel's hex address (each 32-bit word in this machine's little-endian order) as lsof writes it. */
export const addressOf = (hex: string): string | null => {
  const m = /^([0-9A-F]{8}|[0-9A-F]{32}):([0-9A-F]{4})$/i.exec(hex);
  if (m === null) return null;
  const [, words, port] = m as unknown as [string, string, string];
  const bytes = (words.match(/.{8}/g) ?? []).flatMap((w) => (w.match(/../g) ?? []).reverse().map((b) => Number.parseInt(b, 16)));
  const at = Number.parseInt(port, 16);
  if (bytes.every((b) => b === 0)) return `*:${at}`;
  if (words.length === V4_CHARS) return `${bytes.join(".")}:${at}`;
  const groups = Array.from({ length: 8 }, (_, i) => (((bytes[i * 2] as number) << 8) | (bytes[i * 2 + 1] as number)).toString(16));
  const host = new URL(`http://[${groups.join(":")}]`).hostname;
  return `${host}:${at}`;
};

/** `/proc/net/tcp` or `tcp6`: each listening socket's inode and address. */
export const parseProcNet = (text: string): Map<string, string> => {
  const out = new Map<string, string>();
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    const address = f[3] === LISTEN ? addressOf(f[1] ?? "") : null;
    if (address !== null && f[9] !== undefined) out.set(f[9], address);
  }
  return out;
};

const quiet = <A>(p: Promise<A>, none: A): Promise<A> => p.catch(() => none);

export const readProc = async (root = "/proc"): Promise<{ readonly listens: ReadonlyArray<LsofListen>; readonly cwds: ReadonlyMap<number, string> }> => {
  const [v4, v6] = await Promise.all(["tcp", "tcp6"].map((f) => quiet(readFile(`${root}/net/${f}`, "utf8"), "")));
  const sockets = new Map([...parseProcNet(v4 ?? ""), ...parseProcNet(v6 ?? "")]);
  const listens: LsofListen[] = [];
  const cwds = new Map<number, string>();
  if (sockets.size === 0) return { listens, cwds };
  const pids = (await quiet(readdir(root), [])).filter((n) => /^\d+$/.test(n));
  for (const name of pids) {
    const dir = `${root}/${name}`;
    const links = await Promise.all((await quiet(readdir(`${dir}/fd`), [])).map((fd) => quiet(readlink(`${dir}/fd/${fd}`), "")));
    const held = new Set(links.flatMap((l) => sockets.get(SOCKET.exec(l)?.[1] ?? "") ?? []));
    if (held.size === 0) continue;
    const pid = Number(name);
    const process = (await quiet(readFile(`${dir}/comm`, "utf8"), "")).trim();
    for (const address of held) listens.push({ pid, process, address, port: Number(address.slice(address.lastIndexOf(":") + 1)) });
    const cwd = await quiet(readlink(`${dir}/cwd`), "");
    if (cwd !== "") cwds.set(pid, cwd);
  }
  return { listens, cwds };
};
