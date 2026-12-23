import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { CAPABILITIES_REFRESH_MS, type MachineCapabilities, PACKAGE_MANAGERS, PROBED_SERVICES, type ToolVersion } from "@aftermath/contracts";

/*
 * Runner machines (AFT-627): what this machine can run, as its own server probes it: OS and arch,
 * CPU, memory, Xcode and simulators, Docker, a display, Node and the package managers on the PATH,
 * the local services that answer, and its free test slots. Every probe that cannot tell answers
 * "none" (never an error); a command that hangs is cut off after `COMMAND_TIMEOUT_MS`.
 */

const COMMAND_TIMEOUT_MS = 8000;
const SERVICE_TIMEOUT_MS = 400;

/** Runs a command; its trimmed stdout, or undefined when it is missing, fails or times out. */
export type CommandRunner = (cmd: string, args: readonly string[]) => Promise<string | undefined>;

const COMMAND_OPTIONS = { timeout: COMMAND_TIMEOUT_MS, encoding: "utf8", maxBuffer: 4 * 1024 * 1024 } as const;

export const runCommand: CommandRunner = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, [...args], COMMAND_OPTIONS, (error, stdout) => resolve(error === null ? String(stdout).trim() : undefined));
  });

/**
 * `<dataDir>/probe-pids`: the probe commands still running. A SIGKILLed server ends none of them
 * (a `docker info` waiting on its daemon outlives it, AFT-656); the next server of the data dir
 * sweeps them at boot, as it does its terminals and agents (`openPidRecord`).
 */
export const PROBE_PIDS_FILE = "probe-pids";

/** Where a recorded runner keeps its children's pids (`PidRecordStore`). */
export interface ProbeChildRecord {
  readonly add: (pid: number) => unknown;
  readonly remove: (pid: number) => void;
}

/** `runCommand`, with each child in `record` from its spawn until it ends. */
export const recordedRunner =
  (record: ProbeChildRecord): CommandRunner =>
  (cmd, args) =>
    new Promise((resolve) => {
      const child = execFile(cmd, [...args], COMMAND_OPTIONS, (error, stdout) => {
        if (child.pid !== undefined) record.remove(child.pid);
        resolve(error === null ? String(stdout).trim() : undefined);
      });
      // No pid: the command never started (missing), so nothing can outlive the server.
      if (child.pid !== undefined) void record.add(child.pid);
    });

/** Whether something answers on loopback `port`. */
export const portOpen = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(SERVICE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

export interface ProbeDeps {
  readonly run: CommandRunner;
  readonly portOpen: (port: number) => Promise<boolean>;
  readonly platform: string;
  readonly arch: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cpuModel: string | null;
  readonly cores: number;
  readonly memTotal: number;
  /** The OS release when no command names it (`os.release()`). */
  readonly kernel: string;
  /** Reads a file's text (Linux `/etc/os-release`); undefined when unreadable. */
  readonly readText: (path: string) => Promise<string | undefined>;
  readonly testSlots: () => { readonly total: number; readonly free: number } | null;
  readonly now: () => number;
}

export const systemProbeDeps = (testSlots: ProbeDeps["testSlots"] = () => null, run: CommandRunner = runCommand): ProbeDeps => ({
  run,
  portOpen,
  platform: platform(),
  arch: arch(),
  env: process.env,
  cpuModel: cpus()[0]?.model.trim() ?? null,
  cores: cpus().length,
  memTotal: totalmem(),
  kernel: release(),
  readText: (path) => readFile(path, "utf8").catch(() => undefined),
  testSlots,
  now: Date.now,
});

/** The first version-looking token of a tool's output ("v24.1.0" → "24.1.0", "Xcode 26.1" → "26.1"). */
export const versionOf = (text: string | undefined): string | null => {
  if (text === undefined) return null;
  const m = /(\d+(?:\.\d+)+)/.exec(text);
  return m?.[1] ?? (text.trim() === "" ? null : text.trim().split("\n")[0]!.slice(0, 40));
};

/** `PRETTY_NAME` of a Linux `/etc/os-release`. */
export const linuxPrettyName = (text: string | undefined): string | null => {
  const m = /^PRETTY_NAME="?([^"\n]*)"?$/m.exec(text ?? "");
  return m?.[1]?.trim() || null;
};

/** Available iOS simulators in `xcrun simctl list devices available -j`. */
export const simulatorCount = (json: string | undefined): number | null => {
  if (json === undefined) return null;
  try {
    const parsed = JSON.parse(json) as { devices?: Record<string, unknown[]> };
    let n = 0;
    for (const [runtime, list] of Object.entries(parsed.devices ?? {})) if (/iOS/i.test(runtime) && Array.isArray(list)) n += list.length;
    return n;
  } catch {
    return null;
  }
};

/** A display an Electron app or headed browser can use: a Mac's window server; on Linux an X11 or Wayland display. */
export const hasDisplay = (os: string, env: ProbeDeps["env"]): boolean =>
  os === "darwin" ? true : os === "win32" ? true : Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);

/** Probes everything (the slow part: every command at once). */
export const probeCapabilities = async (d: ProbeDeps): Promise<MachineCapabilities> => {
  const mac = d.platform === "darwin";
  const [osVersion, xcode, simulators, docker, node, managers, services] = await Promise.all([
    mac ? d.run("sw_vers", ["-productVersion"]).then((v) => (v === undefined ? `Darwin ${d.kernel}` : `macOS ${v}`)) : d.platform === "linux" ? d.readText("/etc/os-release").then((t) => linuxPrettyName(t) ?? `Linux ${d.kernel}`) : Promise.resolve(`${d.platform} ${d.kernel}`),
    mac ? d.run("xcodebuild", ["-version"]).then(versionOf) : Promise.resolve(null),
    mac ? d.run("xcrun", ["simctl", "list", "devices", "available", "-j"]).then(simulatorCount) : Promise.resolve(null),
    // `docker info` answers only when its daemon does: a CLI without a running daemon is no Docker.
    d.run("docker", ["info", "--format", "{{.ServerVersion}}"]).then((v) => (v === undefined || v === "" ? null : v)),
    d.run("node", ["--version"]).then(versionOf),
    Promise.all(PACKAGE_MANAGERS.map((name) => d.run(name, ["--version"]).then((v): ToolVersion | undefined => (v === undefined ? undefined : { name, version: versionOf(v) })))),
    Promise.all(PROBED_SERVICES.map((s) => d.portOpen(s.port).then((open): string | undefined => (open ? s.name : undefined)))),
  ]);
  return {
    os: d.platform,
    arch: d.arch,
    osVersion,
    cpuModel: d.cpuModel,
    cores: d.cores,
    memTotal: d.memTotal,
    testSlots: d.testSlots(),
    xcode,
    simulators: simulators === 0 ? null : simulators,
    docker,
    display: hasDisplay(d.platform, d.env),
    node,
    packageManagers: managers.filter((m): m is ToolVersion => m !== undefined),
    services: services.filter((s): s is string => s !== undefined),
    probedAt: new Date(d.now()).toISOString(),
  };
};

/**
 * This machine's capabilities, probed at most every `CAPABILITIES_REFRESH_MS` (or on `refresh`);
 * free test slots are read fresh on every ask. Probes running at once share one.
 */
export const makeCapabilitiesProbe = (deps: ProbeDeps) => {
  let cached: { value: MachineCapabilities; at: number } | undefined;
  let inFlight: Promise<MachineCapabilities> | undefined;
  const probe = (): Promise<MachineCapabilities> => {
    inFlight ??= probeCapabilities(deps)
      .then((value) => {
        cached = { value, at: deps.now() };
        return value;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
  const get = async (): Promise<MachineCapabilities> => {
    const value = cached !== undefined && deps.now() - cached.at < CAPABILITIES_REFRESH_MS ? cached.value : await probe();
    return { ...value, testSlots: deps.testSlots() };
  };
  return {
    get,
    /** Probes again now. */
    refresh: async (): Promise<MachineCapabilities> => {
      cached = undefined;
      return get();
    },
    /** The last probe, without probing (undefined: none yet). */
    last: (): MachineCapabilities | undefined => (cached === undefined ? undefined : { ...cached.value, testSlots: deps.testSlots() }),
  };
};
export type CapabilitiesProbe = ReturnType<typeof makeCapabilitiesProbe>;
