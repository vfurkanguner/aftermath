import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createReadStream } from "node:fs";
import { createServer } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { decodeWire, encodeWire, WSL_KILL, type WslStart } from "@aftermath/contracts";
import { app } from "electron";

/*
 * Windows' own Linux (WSL). The window is a Windows program; the server, the agents, git and the
 * terminals are Linux ones in the person's own Linux. Everything goes through `wsl.exe`.
 *
 * What runs there is never part of a command line, whose quoting `wsl.exe` and Windows each read their
 * own way: `bash -s` reads it from stdin. bash takes a script from a pipe one character at a time, so
 * whatever follows the script (an archive, the server's messages) is left for what it runs.
 */

/** TEST ONLY, and never in a packaged app: a stand-in for `wsl.exe`. */
const TEST_WSL_ENV = "AFTERMATH_TEST_WSL";
/** By its full path: a `wsl.exe` in the current folder must not win. */
const WSL_EXE = (): string => (app.isPackaged ? undefined : process.env[TEST_WSL_ENV]) ?? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wsl.exe");
/** Its own words in UTF-8 (it speaks UTF-16 otherwise). */
const wslEnv = (): NodeJS.ProcessEnv => ({ ...process.env, WSL_UTF8: "1" });

export interface Ran {
  readonly code: number;
  /** stdout, then stderr. */
  readonly out: string;
  readonly err: string;
}

const KEEP_OUTPUT = 64 * 1024;

/** Runs a program to its end. `input` feeds its stdin: text, then a file. A program that cannot start is code -1. */
export const runProgram = (file: string, args: ReadonlyArray<string>, opts: { readonly input?: string; readonly inputFile?: string; readonly timeoutMs?: number } = {}): Promise<Ran> =>
  new Promise((resolve) => {
    const child = spawn(file, [...args], { env: wslEnv(), windowsHide: true, stdio: "pipe" });
    let out = "";
    let err = "";
    const timer = opts.timeoutMs === undefined ? undefined : setTimeout(() => child.kill(), opts.timeoutMs);
    const end = (code: number): void => {
      clearTimeout(timer);
      resolve({ code, out: out.replaceAll("\0", ""), err: err.replaceAll("\0", "") });
    };
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out = (out + d).slice(-KEEP_OUTPUT)));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err = (err + d).slice(-KEEP_OUTPUT)));
    child.once("error", (e) => {
      err += e.message;
      end(-1);
    });
    child.once("close", (code) => end(code ?? -1));
    // It may end before it read everything (a refused step): its exit says so.
    child.stdin.on("error", () => undefined);
    if (opts.input !== undefined) child.stdin.write(opts.input);
    if (opts.inputFile === undefined) child.stdin.end();
    else createReadStream(opts.inputFile).once("error", () => child.stdin.destroy()).pipe(child.stdin);
  });

export const runWsl = (args: ReadonlyArray<string>, timeoutMs?: number): Promise<Ran> => runProgram(WSL_EXE(), args, timeoutMs === undefined ? {} : { timeoutMs });

/** `script` as one group: `bash -s` reads all of it before it runs any of it, and never what follows it on stdin. */
export const grouped = (script: string): string => `{ ${script.trim().split("\n").map((l) => l.trim()).filter((l) => l !== "").join("\n")}\nexit $?\n}\n`;
/** Text as one word of a script. */
export const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

const inLinux = (distro: string, user: string | undefined): string[] => ["-d", distro, ...(user === undefined ? [] : ["-u", user]), "--cd", "~", "--exec", "bash", "-s"];

/** Runs a bash script in `distro`, as its own user or as `user`; `file` is the script's stdin. */
export const runInLinux = (distro: string, script: string, opts: { readonly user?: string | undefined; readonly file?: string; readonly timeoutMs?: number } = {}): Promise<Ran> =>
  runProgram(WSL_EXE(), inLinux(distro, opts.user), {
    input: grouped(script),
    ...(opts.file === undefined ? {} : { inputFile: opts.file }),
    ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });

/** What the desktop needs of its server's process: Electron's `UtilityProcess` is one, and so is `WslChild`. */
export interface ServerChild {
  readonly pid?: number | undefined;
  postMessage(message: unknown): void;
  kill(): boolean;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
}

/** Where the server was unpacked in which Linux (`wsl-setup.ts`). */
export interface LinuxPlace {
  readonly distro: string;
  /** Whom it runs as, in a Linux whose own default is root. */
  readonly user?: string;
  /** The server's folder, absolute in that Linux. */
  readonly dir: string;
}

/** Starts the server in Linux; `packages/server/src/wsl.ts` is the other end. */
export const startInLinux = (place: LinuxPlace, start: WslStart): ServerChild => {
  const events = new EventEmitter();
  const child = spawn(WSL_EXE(), inLinux(place.distro, place.user), { env: wslEnv(), windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
  const post = (message: unknown): void => {
    if (child.stdin.writable) child.stdin.write(`${encodeWire(message)}\n`);
  };
  child.stdin.on("error", () => undefined);
  child.stdin.write(grouped(`exec ${quoted(`${place.dir}/node`)} ${quoted(`${place.dir}/dist/wsl.js`)}`));
  post(start);
  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = decodeWire(line);
    if (message !== undefined) events.emit("message", message);
  });
  let ended = false;
  const end = (code: number): void => {
    if (ended) return;
    ended = true;
    events.emit("exit", code);
  };
  child.once("error", () => end(-1));
  child.once("exit", (code) => end(code ?? -1));
  return {
    get pid() {
      return ended ? undefined : child.pid;
    },
    postMessage: post,
    // Ending `wsl.exe` would leave the Linux side running: the server is asked, and its end ends both.
    kill: () => {
      post(WSL_KILL);
      return true;
    },
    on: (event: string, listener: (...args: never[]) => void) => events.on(event, listener as (...args: unknown[]) => void),
    once: (event: string, listener: (...args: never[]) => void) => events.once(event, listener as (...args: unknown[]) => void),
  };
};

/**
 * A port free on the Windows side. Windows passes `127.0.0.1` on to Linux only where nothing of its own
 * listens, so the server is told a port rather than picking one there.
 */
export const freeWindowsPort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (typeof address === "object" && address !== null ? resolve(address.port) : reject(new Error("no free port"))));
    });
  });

const REACH_MS = 15_000;
const REACH_EVERY_MS = 250;
/** Whether Windows gets through to the server in Linux (it takes a moment after a port opens there). */
export const reachable = async (port: number): Promise<boolean> => {
  for (const end = Date.now() + REACH_MS; Date.now() < end; await new Promise((r) => setTimeout(r, REACH_EVERY_MS))) {
    const ok = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then(
      () => true,
      () => false,
    );
    if (ok) return true;
  }
  return false;
};

/** A folder picked in Windows, as that Linux names it; null when it cannot see it. */
export const linuxPath = async ({ distro, user }: LinuxPlace, windowsPath: string): Promise<string | null> => {
  const r = await runInLinux(distro, `p=$(wslpath -u ${quoted(windowsPath)}) && [ -d "$p" ] && printf %s "$p"`, { user, timeoutMs: 15_000 });
  return r.code === 0 && r.out.startsWith("/") ? r.out : null;
};
