import { spawn } from "node:child_process";
import { connect } from "node:net";
import { Duplex } from "node:stream";
import { within } from "./lsof.js";
import { type ProcSnapshot, readProcPorts } from "./proc-ports.js";

/*
 * A connection to a dev server on this machine's localhost. On Linux an agent's Bash has a network
 * of its own (bubblewrap): its server is reached by entering that network (`nsenter`, allowed to the
 * user who made it) with a small relay (`socat`, which that sandbox needs anyway).
 */

const CONNECT_MS = 5_000;
/** How old a shared read of the ports may be. */
const FRESH_MS = 1_000;

const reserved = new Set<number>();
/** A port nothing may be connected to here (this server's own). */
export const reserveLocalPort = (port: number): void => void reserved.add(port);
export const isReservedLocalPort = (port: number): boolean => reserved.has(port);

let last: { readonly at: number; readonly read: Promise<ProcSnapshot> } | null = null;
/** One page opens many connections at once: they share a read. */
const snapshot = (): Promise<ProcSnapshot> => {
  if (last === null || Date.now() - last.at > FRESH_MS) last = { at: Date.now(), read: readProcPorts() };
  return last.read;
};

const direct = (port: number): Promise<Duplex> => {
  const to = (host: string) =>
    new Promise<Duplex>((resolve, reject) => {
      const socket = connect({ host, port });
      socket.setTimeout(CONNECT_MS, () => socket.destroy(new Error("timeout")));
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.setTimeout(0);
        socket.off("error", reject);
        socket.setNoDelay(true);
        resolve(socket);
      });
    });
  // Vite listens on `localhost`, which may be only one of the two.
  return to("127.0.0.1").catch(() => to("::1"));
};

const through = (pid: number, address: string, port: number): Duplex => {
  const host = address.startsWith("[") ? "TCP6:[::1]" : "TCP4:127.0.0.1";
  const child = spawn("nsenter", ["--preserve-credentials", "-U", "-n", "-t", String(pid), "socat", "-", `${host}:${port},connect-timeout=5,nodelay`], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const duplex = Duplex.from({ writable: child.stdin, readable: child.stdout } as unknown as Iterable<Buffer>);
  child.once("error", (e) => duplex.destroy(e));
  duplex.once("close", () => child.kill());
  return duplex;
};

/** Connects to `port` on localhost; `near`: a folder, whose own server is meant when more than one holds the port. */
export const connectLocalPort = async (port: number, opts: { readonly near?: string } = {}): Promise<Duplex> => {
  if (!Number.isInteger(port) || port < 1 || port > 65_535 || reserved.has(port)) throw new Error("refused");
  if (process.platform !== "linux") return direct(port);
  const { listens, cwds, own } = await snapshot();
  const holds = listens.filter((l) => l.port === port);
  const { near } = opts;
  const mine = near === undefined ? undefined : holds.find((l) => within(cwds.get(l.pid) ?? "/", near));
  const found = mine ?? holds.find((l) => l.net === own) ?? holds[0];
  // Not a process of this user's, or it started within the last read: the host's own network is tried.
  return found === undefined || found.net === own ? direct(port) : through(found.pid, found.address, port);
};
