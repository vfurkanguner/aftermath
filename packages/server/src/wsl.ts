/*
 * The server's entry inside Windows' own Linux (WSL). The desktop app is a Windows program there, so
 * no `utilityProcess` joins the two: it starts this file with `wsl.exe` and talks over stdin and
 * stdout. This gives `process` the same `parentPort` Electron would, then runs `main.js` as it is.
 *
 * One marked line of JSON per message (`wsl-wire.ts`). Anything else on
 * stdout is not ours and the desktop ignores it; what this process itself prints goes to stderr.
 */
import { EventEmitter } from "node:events";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { appFolders, decodeWire, encodeWire, type WslStart, WSL_KILL } from "@aftermath/contracts";

/** A server that has not ended by itself this long after its window went away is ended. */
const ORPHAN_EXIT_MS = 10_000;

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);

class Port extends EventEmitter {
  /** Until `main.js` listens, messages wait (Electron's port does the same). */
  private waiting: unknown[] | null = [];
  postMessage(message: unknown): void {
    write(`${encodeWire(message)}\n`);
  }
  receive(data: unknown): void {
    if (this.waiting !== null) this.waiting.push(data);
    else this.emit("message", { data });
  }
  open(): void {
    const waiting = this.waiting ?? [];
    this.waiting = null;
    for (const data of waiting) this.emit("message", { data });
  }
}

const port = new Port();
let start: WslStart | undefined;

const begin = async (first: WslStart): Promise<void> => {
  start = first;
  Object.assign(process.env, first.env);
  Object.assign(process, { parentPort: port });
  await import("./main.js");
  port.open();
};

/** The desktop names the data folder only: where it lies is this Linux's to say. */
const placed = (message: unknown): unknown =>
  typeof message === "object" && message !== null && (message as { type?: unknown }).type === "config"
    ? { ...message, dataDir: join(appFolders("linux", process.env, homedir(), join).data, start?.dataFolder ?? "Aftermath") }
    : message;

const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
lines.on("line", (line) => {
  const message = decodeWire(line);
  if (message === undefined) return;
  if (message === WSL_KILL) process.kill(process.pid, "SIGTERM");
  else if (start === undefined) void begin(message as WslStart);
  else port.receive(placed(message));
});
// The desktop is gone (it quit, crashed, or Windows ended it): the agents end with it.
lines.on("close", () => {
  port.emit("close");
  setTimeout(() => process.exit(0), ORPHAN_EXIT_MS).unref();
  if (start === undefined) process.exit(0);
});
