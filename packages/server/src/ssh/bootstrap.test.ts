import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { pairOfferOf, REMOTE_UNIT, runsAsOf, startScript, stopScript, supervisorChoiceScript } from "./bootstrap.js";

/*
 * AFT-647: which way the remote server is kept running, decided on the remote by what it has. The
 * choice runs here in `sh` with stand-ins for `uname`, `systemctl`, `loginctl` and `launchctl` on PATH.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A remote with these commands (each a shell body); `uname -s` answers `os`. */
const choose = (os: string, bins: Record<string, string>) => {
  const home = mkdtempSync(join(tmpdir(), "aft-647-"));
  dirs.push(home);
  const bin = join(home, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries({ uname: `echo ${os}`, ...bins })) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const r = spawnSync("/bin/sh", ["-c", supervisorChoiceScript()], { env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, USER: "me" }, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return runsAsOf(r.stdout);
};

const NO_BUS = 'echo "Failed to connect to bus: No medium found" >&2; exit 1';

describe("the remote server's supervisor", () => {
  test("Linux with a systemd user session and linger: a systemd unit that restarts on reboot", () => {
    expect(choose("Linux", { systemctl: "exit 0", loginctl: "exit 0" })).toEqual({ mode: "service", manager: "systemd", note: "" });
  });

  test("linger refused: detached (a unit would stop with the SSH session), and says why", () => {
    const r = choose("Linux", { systemctl: "exit 0", loginctl: 'echo "Could not enable linger: Access denied" >&2; exit 1' });
    expect(r?.mode).toBe("until-restart");
    expect(r?.manager).toBe("none");
    expect(r?.note).toContain("linger");
    expect(r?.note).toContain("Access denied");
  });

  test("macOS with launchd: a launchd agent", () => {
    expect(choose("Darwin", { launchctl: "exit 0" })).toMatchObject({ mode: "service", manager: "launchd" });
  });

  test("no systemd user bus (a container): detached, with the reason", () => {
    const r = choose("Linux", { systemctl: NO_BUS });
    expect(r).toMatchObject({ mode: "until-restart", manager: "none" });
    expect(r?.note).toContain("Failed to connect to bus");
  });

  test("neither systemctl nor launchctl: detached", () => {
    expect(choose("Linux", {})).toMatchObject({ mode: "until-restart", manager: "none" });
  });

  test("a systemctl on macOS is not used when there is no user bus; launchd is", () => {
    expect(choose("Darwin", { systemctl: NO_BUS, launchctl: "exit 0" })).toMatchObject({ mode: "service", manager: "launchd" });
  });
});

/*
 * The whole start step against the e2e's fake `systemctl --user` (a user bus, linger allowed) and a
 * stand-in server release (`serve` idles, `pair --json` answers an offer): the unit it writes, an
 * upgrade, and Remove's stop.
 */
describe("the start step with systemd", () => {
  const FAKE_BIN = join(import.meta.dirname, "..", "..", "..", "..", "e2e", "fixtures", "fake-ssh", "bin");
  const FAKE_CLI = `const a = process.argv.slice(2);
if (a[0] === "pair") { console.log(JSON.stringify({ state: "offer", link: "x" })); process.exit(0); }
require("fs").appendFileSync(require("path").join(a[a.indexOf("--data-dir") + 1], "starts"), process.argv[1] + "\\n");
setInterval(() => {}, 1000);`;

  const remote = () => {
    const home = mkdtempSync(join(tmpdir(), "aft-647-remote-"));
    dirs.push(home);
    for (const v of ["1.0.0", "1.1.0"]) {
      mkdirSync(join(home, ".aftermath", "server", v, "dist"), { recursive: true });
      writeFileSync(join(home, ".aftermath", "server", v, "dist", "cli.js"), FAKE_CLI);
    }
    const env = { HOME: home, PATH: `${FAKE_BIN}:${dirname(process.execPath)}:/usr/bin:/bin`, FAKE_SSH_SYSTEMD: "1", USER: "me", SHELL: "/bin/sh" };
    const sh = (script: string) => spawnSync("/bin/sh", ["-s"], { input: script, env, encoding: "utf8", timeout: 60_000 });
    const pid = () => Number(readFileSync(join(home, ".aftermath", "run", "pid"), "utf8"));
    const unit = () => readFileSync(join(home, ".config", "systemd", "user", `${REMOTE_UNIT}.service`), "utf8");
    return { home, sh, pid, unit };
  };
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("installs a user unit that restarts always, says it runs as a service, and answers the pair offer", () => {
    const r = remote();
    const out = r.sh(startScript("1.0.0"));
    try {
      expect(out.status, out.stderr).toBe(0);
      expect(runsAsOf(out.stdout)).toEqual({ mode: "service", manager: "systemd", note: "" });
      expect(pairOfferOf(out.stdout)?.state).toBe("offer");
      expect(r.unit()).toContain("Restart=always");
      expect(r.unit()).toMatch(/ExecStart=".*" ".*\/server\/1\.0\.0\/dist\/cli\.js" serve --data-dir ".*\/\.aftermath\/data"/);
      expect(r.unit()).toContain('Environment="AFTERMATH_DIRECT_HOST=127.0.0.1"');
      expect(alive(r.pid())).toBe(true);
    } finally {
      r.sh(stopScript());
    }
  });

  test("a new version swaps the unit's ExecStart and restarts it; the data stays", () => {
    const r = remote();
    try {
      expect(r.sh(startScript("1.0.0")).status).toBe(0);
      const first = r.pid();
      writeFileSync(join(r.home, ".aftermath", "data", "keep"), "mine");
      const again = r.sh(startScript("1.1.0"));
      expect(again.status, again.stderr).toBe(0);
      expect(r.unit()).toContain("/server/1.1.0/dist/cli.js");
      expect(r.unit()).not.toContain("/server/1.0.0/");
      expect(alive(first)).toBe(false);
      expect(alive(r.pid())).toBe(true);
      expect(readFileSync(join(r.home, ".aftermath", "data", "keep"), "utf8")).toBe("mine");
    } finally {
      r.sh(stopScript());
    }
  });

  test("the same version already running is kept (a reconnect never restarts it mid-turn)", () => {
    const r = remote();
    try {
      expect(r.sh(startScript("1.0.0")).status).toBe(0);
      const first = r.pid();
      const again = r.sh(startScript("1.0.0"));
      expect(again.status, again.stderr).toBe(0);
      expect(r.pid()).toBe(first);
      expect(runsAsOf(again.stdout)?.mode).toBe("service");
    } finally {
      r.sh(stopScript());
    }
  });

  test("linger refused: no unit is written, the server runs detached", () => {
    const r = remote();
    try {
      const out = r.sh(startScript("1.0.0").replace("set -eu", "set -eu\nexport FAKE_SSH_LINGER=refuse"));
      expect(out.status, out.stderr).toBe(0);
      expect(runsAsOf(out.stdout)).toMatchObject({ mode: "until-restart", manager: "none" });
      expect(existsSync(join(r.home, ".config", "systemd", "user", `${REMOTE_UNIT}.service`))).toBe(false);
      expect(alive(r.pid())).toBe(true);
    } finally {
      r.sh(stopScript());
    }
  });

  test("a server started before AFT-647 (same version, no supervisor recorded) is moved under the service", () => {
    const r = remote();
    try {
      expect(r.sh(startScript("1.0.0").replace("set -eu", "set -eu\nexport FAKE_SSH_SYSTEMD=0")).status).toBe(0);
      const old = r.pid();
      rmSync(join(r.home, ".aftermath", "run", "supervisor"));
      rmSync(join(r.home, ".aftermath", "run", "runs-as"));
      const again = r.sh(startScript("1.0.0"));
      expect(again.status, again.stderr).toBe(0);
      expect(runsAsOf(again.stdout)).toEqual({ mode: "service", manager: "systemd", note: "" });
      expect(alive(old)).toBe(false);
      expect(r.unit()).toContain("Restart=always");
    } finally {
      r.sh(stopScript());
    }
  });

  test("Remove's stop ends the server and deletes the unit, keeping the data", () => {
    const r = remote();
    expect(r.sh(startScript("1.0.0")).status).toBe(0);
    const pid = r.pid();
    expect(r.sh(stopScript()).status).toBe(0);
    expect(alive(pid)).toBe(false);
    expect(existsSync(join(r.home, ".config", "systemd", "user", `${REMOTE_UNIT}.service`))).toBe(false);
    expect(existsSync(join(r.home, ".aftermath", "data"))).toBe(true);
  });
});
