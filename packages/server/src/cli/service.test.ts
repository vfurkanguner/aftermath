import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { defaultSettings } from "./config.js";
import { dockerManager, dockerRunArgs, launchdManager, launchdPlist, systemdManager, systemdUnit } from "./service.js";
import { fakeSystem } from "../test-support/cli-fakes.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aftermath-cli-svc-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const launch = { node: "/usr/bin/node", cli: "/opt/a b/current/dist/cli.js", configPath: "/home/u/.config/aftermath/server.json" };

describe("aftermath service", () => {
  it("writes a systemd user unit that runs `serve` with no secret, and enables it", () => {
    const sys = fakeSystem({ home, env: { USER: "u" }, answer: (_f, a) => (a.includes("is-active") ? { stdout: "active\n" } : undefined) });
    const m = systemdManager(sys, defaultSettings({}, home), launch, undefined);
    m.install();
    const unit = readFileSync(join(home, ".config", "systemd", "user", "aftermath.service"), "utf8");
    expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/a b/current/dist/cli.js" serve');
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("UMask=0077");
    expect(unit).not.toMatch(/TOKEN/);
    expect(sys.calls.map((c) => [c.file, ...c.args].join(" "))).toEqual([
      "systemctl --user daemon-reload",
      "systemctl --user enable --now aftermath",
      "loginctl enable-linger u",
    ]);
    expect(m.state()).toEqual({ installed: true, running: true, kind: "systemd user unit" });
    m.uninstall();
    expect(m.state().installed).toBe(false);
  });

  it("names the user in a system unit", () => {
    expect(systemdUnit(launch, "system", "svc")).toContain("User=svc\n");
    expect(systemdUnit(launch, "system", "svc")).toContain("WantedBy=multi-user.target");
  });

  it("fails install with the service manager's own message", () => {
    const sys = fakeSystem({ home, answer: (_f, a) => (a.includes("enable") ? { status: 1, stderr: "Failed to connect to bus" } : undefined) });
    expect(() => systemdManager(sys, defaultSettings({}, home), launch, undefined).install()).toThrow(/Failed to connect to bus/);
  });

  it("bootstraps a launchd agent and reads its state", () => {
    const sys = fakeSystem({ home, platform: "darwin", answer: (f, a) => (f === "launchctl" && a[0] === "print" ? { stdout: "\tstate = running\n" } : undefined) });
    const s = { ...defaultSettings({}, home), dataDir: join(home, "data") };
    const m = launchdManager(sys, s, launch);
    m.install();
    expect(existsSync(join(home, "Library", "LaunchAgents", "ai.aftermath.server.plist"))).toBe(true);
    expect(sys.calls.some((c) => c.args[0] === "bootstrap")).toBe(true);
    expect(m.state().running).toBe(true);
    expect(launchdPlist(launch, "/l")).toContain("<string>serve</string>");
  });

  it("falls back to the user domain on a Mac with no one logged in at the console (SSH only)", () => {
    const sys = fakeSystem({
      home,
      platform: "darwin",
      answer: (f, a) => {
        if (f !== "launchctl") return undefined;
        if (a[0] === "bootstrap" && String(a[1]).startsWith("gui/")) return { status: 125, stderr: "Bootstrap failed: 125: Domain does not support specified action" };
        if (a[0] === "print") return String(a[1]).startsWith("user/") ? { stdout: "\tstate = running\n" } : { status: 113, stderr: "Could not find service" };
        return undefined;
      },
    });
    const m = launchdManager(sys, { ...defaultSettings({}, home), dataDir: join(home, "data") }, launch);
    m.install();
    const boots = sys.calls.filter((c) => c.args[0] === "bootstrap").map((c) => String(c.args[1]).split("/")[0]);
    expect(boots).toEqual(["gui", "user"]);
    expect(m.state().running).toBe(true);
    m.restart();
    expect(sys.calls.at(-1)?.args.join(" ")).toMatch(/^kickstart -k user\/\d+\/ai\.aftermath\.server$/);
  });

  it("runs the Docker container with the image's flags and never a token", () => {
    const s = { ...defaultSettings({}, home), mode: "docker" as const, direct: { port: 8443, public: "box.example.com" } };
    const args = dockerRunArgs(s);
    expect(args.join(" ")).toContain("--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined -v aftermath-home:/home/aftermath -p 8443:8443");
    expect(args.join(" ")).toContain("AFTERMATH_DIRECT_PUBLIC=box.example.com");
    expect(args.join(" ")).not.toMatch(/TOKEN/);
    const sys = fakeSystem({ home, answer: (_f, a) => (a[0] === "inspect" ? { stdout: "running\n" } : undefined) });
    const m = dockerManager(sys, s);
    m.install();
    const lines = sys.calls.map((c) => c.args.join(" "));
    expect(lines[0]).toBe("volume create aftermath-home");
    // The token is made inside the volume by the image's own CLI.
    expect(lines[1]).toBe("run --rm -v aftermath-home:/home/aftermath --entrypoint node aftermath-host /opt/aftermath/dist/cli.js init");
    expect(m.state()).toEqual({ installed: true, running: true, kind: "docker container aftermath" });
  });
});
