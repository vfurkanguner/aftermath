import { execFile } from "node:child_process";
import { createPrivateKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect as tcpConnect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { audit } from "./audit.js";
import { guardProcess, type EmulatorGuard } from "./guard.js";

/*
 * adb for the emulators Aftermath started (plan 2026-11-30-device-panel, Task 4): buttons and text
 * on an AVD without a keyboard, launching apps, opening URLs and `device_ui_tree`.
 *
 * Aftermath runs its OWN adb server, never the owner's: `adb -P <free loopback port> nodaemon
 * server` under a guard (`guard.ts`, the emulator's guard script), so it ends with the server even
 * after a SIGKILL. It may know only the emulators it is told to `connect` to (`127.0.0.1:<the
 * emulator's adb port>`), never the owner's devices (review I3). Its env is minimal (`PATH`,
 * `TMPDIR`, `USER`, `LOGNAME`) with a PRIVATE `HOME` under the data dir (`keyHome`), so its key is
 * Aftermath's own: a server that ignored a switch below still could not authenticate to a phone the
 * owner paired with `~/.android/adbkey` (the emulators Aftermath starts get the same key home,
 * `ANDROID_EMULATOR_HOME`). Plus three switches, measured on adb 36.0.0 with `ADB_TRACE=all`:
 * - `ADB_EMU=0`: no scan of the local emulator ports;
 * - `ADB_USB=0`: no USB at all (libusb is never initialised);
 * - `ADB_MDNS=0`: no mDNS discovery, so no wireless-debugging auto-connect.
 *
 * Those switches are undocumented, so the bridge FAILS CLOSED instead of trusting them (fix round 2):
 * - before spawning: `platform-tools/source.properties` `Pkg.Revision` must be at least 36.0.0 (the
 *   version they were measured on); older or unreadable: no adb at all, and every adb action is
 *   refused with copy naming why (`ADB_COPY`);
 * - right after the server is ready, `host:devices-l` must be empty;
 * - before every exec, and every `SCOPE_CHECK_MS` while it runs, `host:devices-l` may list only the
 *   serials this bridge connected;
 * - any other serial: the server is SIGKILLed at once (its guard's group), the serials are logged,
 *   and adb stays off for the rest of this server's life (never restarted).
 *
 * Every command ends with an exit-status marker (`RC_MARK`): a reply without it (a connection
 * closed early, a transport taken by another server) or with a non-zero status is a failure, never
 * an empty success (fix round 2, review item 2).
 *
 * The server is spoken to over its socket protocol (`<hex4 length><request>`, then `OKAY` /
 * `FAIL<hex4><message>`), never through the `adb` client: a client finding no server would start
 * a daemon of its own, which nothing would end.
 */

const LOOPBACK = "127.0.0.1";
/** The switches that keep the server to the emulators it is told about (see the header). */
const SCOPE_ENV: Readonly<Record<string, string>> = { ADB_EMU: "0", ADB_USB: "0", ADB_MDNS: "0", ADB_MDNS_AUTO_CONNECT: "" };
/** What the server takes from the server's own env: what a process needs, nothing about keys. */
const PASSED_ENV = ["PATH", "TMPDIR", "USER", "LOGNAME"] as const;
const LSOF = process.platform === "darwin" ? "/usr/sbin/lsof" : "/usr/bin/lsof";
const LSOF_MS = 5_000;
/** The oldest platform-tools whose scope switches were measured (see the header). */
export const ADB_MIN_REVISION: readonly [number, number, number] = [36, 0, 0];
const REVISION = /^Pkg\.Revision\s*=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/m;
/** How often the scope is checked while the server runs. */
const SCOPE_CHECK_MS = 2_000;
/** A fresh server is checked more often at first: whatever it finds on its own shows up then. */
const SCOPE_CHECK_EARLY_MS = 250;
const SCOPE_EARLY_FOR_MS = 5_000;
/** Every command's last line: `RC_MARK<nonce>=<exit status>`, the nonce new for each call (see the header). */
const RC_MARK = "__AFTERMATH_RC_";
const NONCE_BYTES = 8;
const rcTail = (nonce: string): RegExp => new RegExp(`\\n${RC_MARK}${nonce}=(\\d+)\\r?\\n?$`);

/** Why adb is off (fixed copy: the tools and the Device tab show it as is). */
export const ADB_COPY = {
  missing: "adb is not available (Android SDK Platform-Tools is not installed).",
  unreadable:
    "Aftermath's adb is off: the Android SDK Platform-Tools version could not be read (platform-tools/source.properties). Reinstall Platform-Tools in Android Studio's SDK Manager.",
  old: (found: string) =>
    `Aftermath's adb is off: Android SDK Platform-Tools ${found} is older than ${ADB_MIN_REVISION.join(".")}, the oldest version Aftermath has checked to keep its adb away from your own devices. Update Platform-Tools in Android Studio's SDK Manager.`,
  scope:
    "Aftermath's adb is off until Aftermath restarts: its adb server saw a device it was not told to use, so Aftermath stopped it to keep away from your own devices.",
  /**
   * Task 5: Aftermath's own adb is not trusted by this emulator (an AVD first booted by another
   * emulator home keeps that home's key: Android writes its trusted keys once, on the first boot).
   */
  unauthorized:
    "Android is asking whether to allow USB debugging from Aftermath: answer the prompt on the device's screen (choose Always allow from this computer), then try again.",
  /** Task 5: Android shows its "Allow USB debugging?" prompt for another adb (Aftermath never taps it). */
  otherPrompt:
    "Android is asking whether to allow USB debugging from another adb (probably Android Studio's). Answer it on the device's screen first; Aftermath does not tap it.",
  /** `scope` when the installed Platform-Tools is a newer major than the measured one (Task 5). */
  scopeNewer: (found: string) =>
    `Aftermath's adb is off until Aftermath restarts: its adb server saw a device it was not told to use, so Aftermath stopped it to keep away from your own devices. Your Android SDK Platform-Tools ${found} is newer than ${ADB_MIN_REVISION[0]}.x, the version Aftermath checked its adb with, which may be why.`,
} as const;

/** The adb server's env: the passed names, the private key home, plus `SCOPE_ENV`. */
export const adbServerEnv = (env: NodeJS.ProcessEnv, keyHome: string): NodeJS.ProcessEnv => {
  const out: NodeJS.ProcessEnv = {};
  for (const name of PASSED_ENV) if (env[name] !== undefined) out[name] = env[name];
  return { ...out, ...androidKeyEnv(keyHome), HOME: keyHome, ...SCOPE_ENV };
};

/** The key home's `.android` dir, as every Android tool names it (adb reads `$HOME/.android`). */
export const androidKeyEnv = (keyHome: string): Record<string, string> => {
  const dir = join(keyHome, ".android");
  return { ANDROID_USER_HOME: dir, ANDROID_EMULATOR_HOME: dir };
};

const KEY_FILE = "adbkey";
const PUB_FILE = "adbkey.pub";
const RSA_BITS = 2048;
const RSA_EXPONENT = 65537;
const WORD_BITS = 32n;
const KEY_COMMENT = " aftermath@localhost\n";

/** A non-negative integer as `bytes` little-endian bytes. */
const littleEndian = (n: bigint, bytes: number): Buffer => {
  const out = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
};

/**
 * Android's public key format (`android_pubkey_encode`: the modulus length in words, -1/n mod 2^32,
 * n and R^2 mod n little-endian, the exponent), base64, then a comment: what the emulator puts in
 * the guest's `adb_keys` and what adb itself writes beside `adbkey`.
 */
const androidPublicKey = (modulus: bigint): string => {
  const words = RSA_BITS / 32;
  const bytes = RSA_BITS / 8;
  const mod32 = 1n << WORD_BITS;
  // n0inv = -(n^-1) mod 2^32, by Newton's iteration on the low word.
  const n0 = modulus % mod32;
  let inv = 1n;
  for (let i = 0; i < 5; i += 1) inv = (inv * (2n - n0 * inv)) % mod32;
  const n0inv = (mod32 - inv) % mod32;
  const rr = (1n << BigInt(RSA_BITS * 2)) % modulus;
  const head = Buffer.alloc(8);
  head.writeUInt32LE(words, 0);
  head.writeUInt32LE(Number(n0inv), 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt32LE(RSA_EXPONENT, 0);
  return Buffer.concat([head, littleEndian(modulus, bytes), littleEndian(rr, bytes), tail]).toString("base64") + KEY_COMMENT;
};

/** An Android adb public key line: base64 of the 524-byte key struct, then an optional comment. */
const ANDROID_PUBKEY_LINE = /^[A-Za-z0-9+/]{699}=( [\x21-\x7e][\x20-\x7e]*)?$/;
const PUBKEY_MAX_BYTES = 4096;

/**
 * The owner's own adb PUBLIC key, as their adb finds it (`$ANDROID_USER_HOME/adbkey.pub`, else
 * `$ANDROID_SDK_HOME/.android/adbkey.pub`, else `~/.android/adbkey.pub`), read only and only when
 * it is one well-formed key line; null otherwise. The private key beside it is never read.
 */
export const ownerAdbPublicKey = (env: NodeJS.ProcessEnv, home: string): string | null => {
  const dir = env.ANDROID_USER_HOME || (env.ANDROID_SDK_HOME ? join(env.ANDROID_SDK_HOME, ".android") : "") || join(home, ".android");
  let text: string;
  try {
    // Review M4: a regular file of a key line's size, checked before reading (never a FIFO or device).
    const file = join(dir, PUB_FILE);
    const st = statSync(file);
    if (!st.isFile() || st.size > PUBKEY_MAX_BYTES) return null;
    const raw = readFileSync(file);
    if (raw.length > PUBKEY_MAX_BYTES) return null;
    text = raw.toString("utf8").trim();
  } catch {
    return null;
  }
  return ANDROID_PUBKEY_LINE.test(text) ? text : null;
};

/**
 * Aftermath's own adb key in `<keyHome>/.android` (`adbkey`, PKCS#8 PEM as adb writes it), made
 * before the first emulator boots, and `adbkey.pub`, which the emulator hands the guest at boot
 * (`ro.boot.qemu.adb.pubkey`; Android writes it to `/data/misc/adb/adb_keys` on the AVD's FIRST
 * boot only, measured in the android-36.1 Play image's `goldfish_adb_setup`). Task 5: the file
 * holds Aftermath's key and, when given, the owner's own public key on a second line, so an AVD
 * Aftermath boots first also trusts the owner's adb (Android Studio's), which otherwise sees it as
 * unauthorized and makes the guest ask "Allow USB debugging?" over the app. Written before every
 * boot (the owner's key may have changed); `ownerPublicKey` undefined (the adb server's own start)
 * keeps an existing file as it is. The adb server reads only `adbkey`.
 */
export const ensureAdbKey = (keyHome: string, ownerPublicKey?: string | null): void => {
  const dir = join(keyHome, ".android");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyFile = join(dir, KEY_FILE);
  const pubFile = join(dir, PUB_FILE);
  if (!existsSync(keyFile)) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: RSA_BITS, publicExponent: RSA_EXPONENT });
    writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  }
  if (ownerPublicKey === undefined && existsSync(pubFile)) return;
  const jwk = createPrivateKey(readFileSync(keyFile)).export({ format: "jwk" });
  const modulus = BigInt(`0x${Buffer.from(String(jwk.n), "base64url").toString("hex")}`);
  const own = androidPublicKey(modulus);
  writeFileSync(pubFile, ownerPublicKey === null || ownerPublicKey === undefined ? own : `${own}${ownerPublicKey}\n`, { mode: 0o644 });
};

/** `Pkg.Revision` of a platform-tools `source.properties`: null when the file cannot be read or has none. */
const revisionOf = (file: string): { text: string; parts: [number, number, number] } | null => {
  let body: string;
  try {
    body = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  const m = REVISION.exec(body);
  if (m === null) return null;
  const parts: [number, number, number] = [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)];
  return { text: parts.join("."), parts };
};
const atLeast = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < b.length; i += 1) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
};

/** A command wrapped so its exit status is its output's last line. */
const withStatus = (command: string, nonce: string): string => `{ ${command} ; }; printf '\\n${RC_MARK}${nonce}=%d\\n' "$?"`;

/** The pid listening on loopback `port`, or null (review M6: whose server answered). */
const listenerPid = (port: number): Promise<number | null> =>
  new Promise((resolve) => {
    execFile(LSOF, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { timeout: LSOF_MS }, (_error, stdout) => {
      const pid = Number(String(stdout).trim().split("\n")[0]);
      resolve(Number.isInteger(pid) && pid > 0 ? pid : null);
    });
  });
const SERVER_READY_MS = 10_000;
const READY_POLL_MS = 100;
/** A fresh connection's device may be offline or unauthorized for a moment. */
const TRANSPORT_WAIT_MS = 15_000;
const TRANSPORT_POLL_MS = 300;
const STATUS_BYTES = 4;
const LENGTH_HEX = 4;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line: string): void => console.error(`[server] ${line}`);

/** A free loopback port, as the OS hands one out (released at once; the adb server binds it next). */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, LOOPBACK, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

/** Quotes one argument for the device's `sh -c`. */
export const shellQuote = (arg: string): string => `'${arg.replace(/'/g, `'\\''`)}'`;

export class AdbError extends Error {}
/** adb is off for a reason the owner can act on (`ADB_COPY`); the message is the copy. */
export class AdbUnavailable extends Error {}
/** The device command ran to its end and exited non-zero; `stdout` is what it printed. */
export class AdbCommandFailed extends Error {
  constructor(
    readonly status: number,
    readonly stdout: Buffer,
  ) {
    super(`adb: the device command exited with status ${status}`);
  }
}

/** One request on a fresh socket; resolves with the socket after `OKAY`. */
const request = (port: number, payload: string, socket?: Socket): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const s = socket ?? tcpConnect({ host: LOOPBACK, port });
    let buffered = Buffer.alloc(0);
    const fail = (error: Error): void => {
      cleanup();
      s.destroy();
      reject(error);
    };
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length < STATUS_BYTES) return;
      const status = buffered.subarray(0, STATUS_BYTES).toString("latin1");
      if (status === "OKAY") {
        cleanup();
        // Paused until the next reader attaches: a flowing socket with no listener drops what
        // arrives (and an unshifted tail would be emitted to nobody).
        s.pause();
        const rest = buffered.subarray(STATUS_BYTES);
        if (rest.length > 0) s.unshift(rest);
        resolve(s);
        return;
      }
      if (status !== "FAIL") return fail(new AdbError(`adb: unexpected reply ${JSON.stringify(status)}`));
      if (buffered.length < STATUS_BYTES + LENGTH_HEX) return;
      const length = Number.parseInt(buffered.subarray(STATUS_BYTES, STATUS_BYTES + LENGTH_HEX).toString("latin1"), 16);
      if (buffered.length < STATUS_BYTES + LENGTH_HEX + length) return;
      fail(new AdbError(buffered.subarray(STATUS_BYTES + LENGTH_HEX, STATUS_BYTES + LENGTH_HEX + length).toString("utf8")));
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new AdbError("adb: the server closed the connection"));
    const cleanup = (): void => {
      s.off("data", onData);
      s.off("error", onError);
      s.off("close", onClose);
    };
    s.on("data", onData);
    s.on("error", onError);
    s.on("close", onClose);
    // A socket handed on from an earlier request was paused there: this reader takes it up.
    s.resume();
    const body = Buffer.from(payload, "utf8");
    s.write(Buffer.concat([Buffer.from(body.length.toString(16).padStart(LENGTH_HEX, "0"), "latin1"), body]));
  });

/** Everything the socket sends until it closes (bounded), or a timeout. */
const readAll = (s: Socket, timeoutMs: number): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      s.destroy();
      reject(new AdbError("adb: the command timed out"));
    }, timeoutMs);
    s.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT_BYTES) {
        clearTimeout(timer);
        s.destroy();
        reject(new AdbError("adb: the output is too large"));
        return;
      }
      chunks.push(chunk);
    });
    s.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    s.once("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.once("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.resume();
  });

/** A length-prefixed reply after `OKAY` (`host:` requests that answer with text). */
const readReply = async (s: Socket, timeoutMs: number): Promise<string> => {
  const all = await readAll(s, timeoutMs);
  if (all.length < LENGTH_HEX) return all.toString("utf8");
  const length = Number.parseInt(all.subarray(0, LENGTH_HEX).toString("latin1"), 16);
  return all.subarray(LENGTH_HEX, LENGTH_HEX + length).toString("utf8");
};

export interface AdbOptions {
  /** `<sdk>/platform-tools/adb`, or null when the SDK has none. */
  readonly binary: string | null;
  /** `<sdk>/platform-tools/source.properties` (its `Pkg.Revision` gates the spawn). */
  readonly sourceProperties: string | null;
  readonly env: NodeJS.ProcessEnv;
  /** The server's private `HOME` (its key), under the data dir; created on the first start. */
  readonly keyHome: string;
  /** Each process started (the guard, the adb server), for the pid record. */
  readonly onProcess: (pid: number) => void;
  readonly onExit: (pid: number) => void;
  /** E2E only (`AFTERMATH_TEST_NO_ADB_FILE`): while this file exists, adb counts as not installed. */
  readonly testNoAdbFile?: string | undefined;
  /** E2E only (`AFTERMATH_TEST_ADB_SOURCE_PROPERTIES`): read instead of the SDK's `source.properties`. */
  readonly testSourceProperties?: string | undefined;
  /** E2E only (`AFTERMATH_TEST_ADB_EMU_SCAN`): the server runs WITHOUT `ADB_EMU=0`, to prove the scope gate. */
  readonly testEmulatorScan?: boolean | undefined;
}

interface Running {
  /** Null while the server is being started. */
  guard: EmulatorGuard | null;
  port: Promise<number>;
  timer: NodeJS.Timeout | null;
  /** The adb server's pid once it is known. */
  adbPid: number | null;
}

const exited = (guard: EmulatorGuard): boolean => guard.child.exitCode !== null || guard.child.signalCode !== null;
/** Whether `pid` still runs (its guard waits on its stdin, not on the server, so it outlives a server that died). */
const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The serials of a `host:devices-l` reply. */
const serialsOf = (listing: string): string[] =>
  listing
    .split("\n")
    .map((line) => line.trim().split(/\s+/)[0] ?? "")
    .filter((serial) => serial !== "");

export class AdbBridge {
  private server: Running | null = null;
  private stopped = false;
  /** Serials this bridge asked the server to connect to (the only ones it may list). */
  private readonly connected = new Set<string>();
  /** Set once the server listed a serial it was not told about: adb stays off (fail closed). */
  private scopeBroken: ReadonlyArray<string> | null = null;
  private warnedNewer = false;

  constructor(private readonly opts: AdbOptions) {}

  /** Why adb cannot be used now (fixed copy), or null when it can. */
  problem(): string | null {
    if (this.opts.binary === null) return ADB_COPY.missing;
    if (this.opts.testNoAdbFile !== undefined && existsSync(this.opts.testNoAdbFile)) return ADB_COPY.missing;
    if (this.scopeBroken !== null) return this.scopeCopy();
    const revision = this.revision();
    if (revision === null) return ADB_COPY.unreadable;
    if (!atLeast(revision.parts, ADB_MIN_REVISION)) return ADB_COPY.old(revision.text);
    // Newer majors are used (an update must not switch adb off), but said loudly: the switches were
    // measured on 36 only, and the scope gate is then the only proof (fix round 3 ruling).
    if (revision.parts[0] > ADB_MIN_REVISION[0] && !this.warnedNewer) {
      this.warnedNewer = true;
      log(`WARNING adb: platform-tools ${revision.text} is newer than the measured ${ADB_MIN_REVISION[0]}.x; its scope switches are unverified there, and Aftermath relies on its scope gate (devices-l before every command and every 2 s)`);
    }
    return null;
  }

  private revision(): { text: string; parts: [number, number, number] } | null {
    const file = this.opts.testSourceProperties ?? this.opts.sourceProperties;
    return file === null ? null : revisionOf(file);
  }

  /** The scope copy, naming the Platform-Tools version when it is newer than the measured one. */
  private scopeCopy(): string {
    const revision = this.revision();
    return revision !== null && revision.parts[0] > ADB_MIN_REVISION[0] ? ADB_COPY.scopeNewer(revision.text) : ADB_COPY.scope;
  }

  get available(): boolean {
    return this.problem() === null;
  }

  /**
   * Runs `command` (a device shell line) on the emulator of `avd` whose adb port is `adbPort`; its
   * stdout. Rejects `AdbUnavailable` (adb is off), `AdbCommandFailed` (a non-zero exit) or
   * `AdbError` (no exit status came back: the command may not have run, or not to its end).
   */
  async exec(avd: string, adbPort: number, command: string, timeoutMs: number): Promise<Buffer> {
    const port = await this.ensureServer();
    const serial = `${LOOPBACK}:${adbPort}`;
    audit("adb", [avd, serial, command]);
    const deadline = Date.now() + TRANSPORT_WAIT_MS;
    for (;;) {
      let socket: Socket | null = null;
      try {
        await this.checkScope(port);
        socket = await request(port, `host:transport:${serial}`);
        // A new nonce per call: output that happens to end like a marker cannot pass for this one.
        const nonce = randomBytes(NONCE_BYTES).toString("hex");
        await request(port, `exec:${withStatus(command, nonce)}`, socket);
        const out = await readAll(socket, timeoutMs);
        const tail = rcTail(nonce).exec(out.toString("latin1"));
        if (tail === null) {
          log(`adb: a command ended without its exit status (${out.length} bytes came back)`);
          throw new AdbError("adb: the command ended without its exit status (the connection closed before it finished)");
        }
        const stdout = out.subarray(0, tail.index);
        const status = Number(tail[1]);
        if (status !== 0) throw new AdbCommandFailed(status, stdout);
        return stdout;
      } catch (error) {
        socket?.destroy();
        if (this.scopeBroken !== null) throw new AdbUnavailable(this.scopeCopy());
        if (error instanceof AdbUnavailable || error instanceof AdbCommandFailed) throw error;
        const message = error instanceof Error ? error.message : String(error);
        // Not connected yet, or the device is still offline/unauthorized: (re)connect and retry.
        // Only refusals that come before the command ran: nothing is ever run twice.
        if (!/not found|offline|unauthorized|authorizing|connecting/i.test(message) || Date.now() > deadline) {
          // Still unauthorized at the deadline: the guest is asking about Aftermath's key (Task 5).
          if (/unauthorized/i.test(message)) throw new AdbUnavailable(ADB_COPY.unauthorized);
          throw error;
        }
        await this.connectDevice(port, serial).catch(() => undefined);
        await sleep(TRANSPORT_POLL_MS);
      }
    }
  }

  /**
   * Task 5b fix round 1: installs an .apk (a host file) on the emulator of `avd` whose adb port is
   * `adbPort`, through Aftermath's own adb server only (`-P` its port, `-s` that one serial), with
   * the scope checked before and after. Rejects like `exec`; a refused install is
   * `AdbCommandFailed` with adb's own words.
   */
  async install(avd: string, adbPort: number, apk: string, timeoutMs: number): Promise<void> {
    // The transport first: connected, the device up, the scope intact (a no-op command).
    await this.exec(avd, adbPort, "true", timeoutMs);
    const port = await this.ensureServer();
    await this.checkScope(port);
    const serial = `${LOOPBACK}:${adbPort}`;
    audit("adb", [avd, serial, `install ${apk}`]);
    const binary = this.opts.binary!;
    const env = adbServerEnv(this.opts.env, this.opts.keyHome);
    const out = await new Promise<{ ok: boolean; text: string }>((resolve) =>
      execFile(binary, ["-P", String(port), "-s", serial, "install", "-r", apk], { timeout: timeoutMs, encoding: "utf8", env, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) =>
        resolve({ ok: error === null && /^Success/m.test(String(stdout)), text: `${String(stdout)}${String(stderr)}` }),
      ),
    );
    await this.checkScope(port);
    if (!out.ok) throw new AdbCommandFailed(1, Buffer.from(out.text, "utf8"));
  }

  private async connectDevice(port: number, serial: string): Promise<string> {
    // Recorded first: a scope check racing the connect must not count it as foreign.
    this.connected.add(serial);
    const s = await request(port, `host:connect:${serial}`);
    return readReply(s, TRANSPORT_WAIT_MS);
  }

  /** `host:devices-l` lists only serials this bridge connected; else the server is ended for good. */
  private async checkScope(port: number): Promise<void> {
    if (this.scopeBroken !== null) throw new AdbUnavailable(this.scopeCopy());
    const listing = await readReply(await request(port, "host:devices-l"), SERVER_READY_MS);
    const foreign = serialsOf(listing).filter((serial) => !this.connected.has(serial));
    if (foreign.length > 0) {
      this.breakScope(foreign);
      throw new AdbUnavailable(this.scopeCopy());
    }
  }

  /** Fail closed: SIGKILL the server's guard group now, log the serials, never start it again. */
  private breakScope(foreign: ReadonlyArray<string>): void {
    if (this.scopeBroken !== null) return;
    this.scopeBroken = foreign;
    const current = this.server;
    this.server = null;
    if (current !== null) {
      if (current.timer !== null) clearTimeout(current.timer);
      current.guard?.cancel();
      current.guard?.release();
    }
    audit("adb-scope-broken", [...foreign]);
    log(`adb: the server listed device(s) it was not told to use (${foreign.join(", ")}); it was ended and adb stays off until Aftermath restarts`);
  }

  private ensureServer(): Promise<number> {
    if (this.stopped) return Promise.reject(new AdbError("adb: the device service is stopping"));
    const why = this.problem();
    if (why !== null) return Promise.reject(new AdbUnavailable(why));
    const binary = this.opts.binary!;
    const current = this.server;
    if (current !== null && (current.guard === null || (!exited(current.guard) && (current.adbPid === null || running(current.adbPid))))) return current.port;
    if (current !== null) {
      // It ended on its own (a crash, a kill): its guard is ended too, and a new server starts.
      if (current.timer !== null) clearTimeout(current.timer);
      log("adb: the server ended on its own; starting a new one");
      current.guard?.cancel();
    }
    // A server that ended on its own starts afresh: it knows no connection any more.
    this.connected.clear();
    const holder: Running = { guard: null, port: Promise.resolve(0), timer: null, adbPid: null };
    const start = async (): Promise<number> => {
      const port = await freePort();
      if (this.stopped) throw new AdbError("adb: the device service is stopping");
      ensureAdbKey(this.opts.keyHome);
      const env = adbServerEnv(this.opts.env, this.opts.keyHome);
      if (this.opts.testEmulatorScan === true) delete env.ADB_EMU;
      const guard = guardProcess([binary, "-P", String(port), "nodaemon", "server"], env, "adb-spawn");
      holder.guard = guard;
      const guardPid = guard.child.pid;
      if (guardPid !== undefined) this.opts.onProcess(guardPid);
      void guard.emulatorPid.then((pid) => {
        if (pid !== null) this.opts.onProcess(pid);
        void guard.exited.then(() => {
          if (pid !== null) this.opts.onExit(pid);
          if (guardPid !== undefined) this.opts.onExit(guardPid);
        });
      });
      const until = Date.now() + SERVER_READY_MS;
      const adbPid = await guard.emulatorPid;
      holder.adbPid = adbPid;
      for (;;) {
        try {
          const s = await request(port, "host:version");
          await readReply(s, SERVER_READY_MS);
          // Review M6: the port was free a moment ago, not reserved; the answer must come from ours.
          if (adbPid === null || (await listenerPid(port)) !== adbPid) throw new AdbError("adb: the port is not our server's");
          break;
        } catch {
          if (exited(guard) || this.stopped || Date.now() > until) {
            guard.release();
            throw new AdbError("adb: the server did not start");
          }
          await sleep(READY_POLL_MS);
        }
      }
      // Fail closed: a fresh server knows nothing; anything it lists, it found on its own.
      if (this.server === holder) {
        await this.checkScope(port);
        // One check at a time (each waits for the last), every 250 ms for the first 5 s, then 2 s.
        const startedAt = Date.now();
        const next = (): void => {
          const wait = Date.now() - startedAt < SCOPE_EARLY_FOR_MS ? SCOPE_CHECK_EARLY_MS : SCOPE_CHECK_MS;
          holder.timer = setTimeout(() => {
            if (this.server !== holder) return;
            void this.checkScope(port)
              .catch(() => undefined)
              .then(() => {
                if (this.server === holder) next();
              });
          }, wait);
          holder.timer.unref();
        };
        next();
      }
      return port;
    };
    const port = start().catch((error: unknown) => {
      if (this.server === holder) this.server = null;
      if (holder.timer !== null) clearTimeout(holder.timer);
      if (holder.guard !== null && !exited(holder.guard) && this.scopeBroken === null) holder.guard.release();
      throw this.scopeBroken !== null ? new AdbUnavailable(this.scopeCopy()) : error;
    });
    holder.port = port;
    this.server = holder;
    return port;
  }

  /** Ends the adb server (its guard's stdin closes). */
  stop(): void {
    this.stopped = true;
    const current = this.server;
    this.server = null;
    if (current === null) return;
    if (current.timer !== null) clearTimeout(current.timer);
    if (current.guard !== null) current.guard.release();
    // Still starting: released once it has a guard (the start sees `stopped` and gives up).
    else void current.port.catch(() => undefined).then(() => current.guard?.release());
  }
}
