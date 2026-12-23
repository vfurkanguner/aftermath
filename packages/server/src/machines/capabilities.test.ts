import { CAPABILITIES_REFRESH_MS } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { capabilitiesOf } from "../remote/link-manager.js";
import { linuxPrettyName, makeCapabilitiesProbe, type ProbeDeps, probeCapabilities, recordedRunner, simulatorCount, versionOf } from "./capabilities.js";

/** A machine whose commands answer from `answers` (`cmd args…` → stdout; missing: the command fails). */
const fakeDeps = (over: Partial<ProbeDeps> & { answers?: Record<string, string>; open?: number[] } = {}): ProbeDeps & { calls: string[] } => {
  const calls: string[] = [];
  const answers = over.answers ?? {};
  let t = 1_000_000;
  return {
    calls,
    run: async (cmd, args) => {
      const key = [cmd, ...args].join(" ");
      calls.push(key);
      return answers[key];
    },
    portOpen: async (port) => (over.open ?? []).includes(port),
    platform: "darwin",
    arch: "arm64",
    env: {},
    cpuModel: "Apple M4",
    cores: 10,
    memTotal: 32e9,
    kernel: "25.5.0",
    readText: async () => undefined,
    testSlots: () => ({ total: 3, free: 2 }),
    now: () => t++,
    ...over,
  };
};

const SIMCTL = JSON.stringify({
  devices: {
    "com.apple.CoreSimulator.SimRuntime.iOS-26-1": [{ name: "iPhone 17" }, { name: "iPhone 17 Pro" }],
    "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [{ name: "Watch" }],
  },
});

describe("probing what a machine can run", () => {
  it("a Mac with Xcode, simulators, Node and pnpm but no Docker daemon", async () => {
    const caps = await probeCapabilities(
      fakeDeps({
        answers: {
          "sw_vers -productVersion": "26.1",
          "xcodebuild -version": "Xcode 26.1\nBuild version 17B55",
          "xcrun simctl list devices available -j": SIMCTL,
          "node --version": "v24.1.0",
          "pnpm --version": "10.12.1",
          "npm --version": "11.0.0",
        },
        open: [5432],
      }),
    );
    expect(caps).toMatchObject({
      os: "darwin",
      arch: "arm64",
      osVersion: "macOS 26.1",
      cores: 10,
      xcode: "26.1",
      simulators: 2,
      docker: null,
      display: true,
      node: "24.1.0",
      packageManagers: [
        { name: "pnpm", version: "10.12.1" },
        { name: "npm", version: "11.0.0" },
      ],
      services: ["postgres"],
      testSlots: { total: 3, free: 2 },
    });
  });

  it("a headless Linux host with Docker: no Xcode asked, no display", async () => {
    const deps = fakeDeps({
      platform: "linux",
      arch: "x64",
      readText: async (path) => (path === "/etc/os-release" ? 'NAME="Ubuntu"\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n' : undefined),
      answers: { "docker info --format {{.ServerVersion}}": "27.3.1", "node --version": "v22.11.0" },
    });
    const caps = await probeCapabilities(deps);
    expect(caps).toMatchObject({ os: "linux", osVersion: "Ubuntu 24.04.1 LTS", xcode: null, simulators: null, docker: "27.3.1", display: false, node: "22.11.0" });
    expect(deps.calls.some((c) => c.startsWith("xcodebuild") || c.startsWith("xcrun"))).toBe(false);
  });

  it("a Linux host with an X11 or Wayland display has one", async () => {
    expect((await probeCapabilities(fakeDeps({ platform: "linux", env: { DISPLAY: ":0" } }))).display).toBe(true);
    expect((await probeCapabilities(fakeDeps({ platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" } }))).display).toBe(true);
  });

  it("reads tool output", () => {
    expect(versionOf("v24.1.0")).toBe("24.1.0");
    expect(versionOf(undefined)).toBeNull();
    expect(linuxPrettyName('PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"')).toBe("Debian GNU/Linux 12 (bookworm)");
    expect(simulatorCount(SIMCTL)).toBe(2);
    expect(simulatorCount("garbage")).toBeNull();
  });
});

describe("refreshing", () => {
  it("probes once per refresh period, reads free test slots on every ask, and probes again on refresh", async () => {
    let t = 0;
    let free = 3;
    const deps = fakeDeps({ now: () => t, testSlots: () => ({ total: 3, free }) });
    const probe = makeCapabilitiesProbe(deps);
    expect(probe.last()).toBeUndefined();
    await probe.get();
    const probes = () => deps.calls.filter((c) => c === "node --version").length;
    expect(probes()).toBe(1);
    free = 1;
    t += 1000;
    expect((await probe.get()).testSlots).toEqual({ total: 3, free: 1 });
    expect(probes()).toBe(1);
    t += CAPABILITIES_REFRESH_MS;
    await probe.get();
    expect(probes()).toBe(2);
    await probe.refresh();
    expect(probes()).toBe(3);
  });

  it("shares one probe between asks at once", async () => {
    const deps = fakeDeps();
    const probe = makeCapabilitiesProbe(deps);
    await Promise.all([probe.get(), probe.get(), probe.get()]);
    expect(deps.calls.filter((c) => c === "node --version")).toHaveLength(1);
  });
});

describe("another machine's answer over its link", () => {
  it("is checked: a well-formed answer is kept, anything else is none", async () => {
    const caps = await probeCapabilities(fakeDeps({ answers: { "node --version": "v24.1.0" } }));
    expect(capabilitiesOf(JSON.parse(JSON.stringify(caps)))).toEqual(caps);
    expect(capabilitiesOf(null)).toBeUndefined();
    expect(capabilitiesOf({ os: "linux" })).toBeUndefined();
    const odd = capabilitiesOf({ ...caps, docker: 5, packageManagers: [{ name: 1 }, { name: "bun", version: "1.2" }], services: ["redis", 3] });
    expect(odd).toMatchObject({ docker: null, packageManagers: [{ name: "bun", version: "1.2" }], services: ["redis"] });
  });
});

// AFT-656: a SIGKILLed server ends none of its probe commands; the record lets the next one sweep them.
describe("recordedRunner", () => {
  it("keeps a probe command's pid in the record while it runs, and drops it once it ends", async () => {
    const live = new Set<number>();
    const seen: number[] = [];
    const run = recordedRunner({
      add: (pid) => {
        live.add(pid);
        seen.push(pid);
      },
      remove: (pid) => live.delete(pid),
    });
    const pending = run(process.execPath, ["-e", "setTimeout(() => console.log('v1.2.3'), 200)"]);
    expect(live.size).toBe(1);
    expect(await pending).toBe("v1.2.3");
    expect(seen).toHaveLength(1);
    expect(live.size).toBe(0);
  });

  it("records nothing for a command that never started", async () => {
    const seen: number[] = [];
    const run = recordedRunner({ add: (pid) => seen.push(pid), remove: () => undefined });
    expect(await run("aftermath-no-such-command-656", ["--version"])).toBeUndefined();
    expect(seen).toEqual([]);
  });
});
