import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { serverPairLinkText } from "@aftermath/contracts";
import { Effect, Exit } from "effect";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { SshConfigFs } from "./config.js";
import type { SshRun } from "./ssh-command.js";
import { makeSshHostsService } from "./ssh-hosts-service.js";

const HOME = "/home/me";
const fsWith = (files: Record<string, string>): SshConfigFs => ({ read: (p) => files[p], list: () => [] });
const CONFIG = { [`${HOME}/.ssh/config`]: "Host build\n  HostName build.example\n  User ci\n", [`${HOME}/.ssh/known_hosts`]: "old.example ssh-ed25519 AAAA\n|1|x=|y= ssh-rsa AAAA\n" };

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const s of servers.splice(0)) s.close();
});
const dataDir = () => {
  const d = mkdtempSync(join(tmpdir(), "ssh-hosts-"));
  dirs.push(d);
  return d;
};

const ok = (stdout: string): SshRun => ({ code: 0, stdout, stderr: "", missing: false });
const sshFailed = (stderr: string): SshRun => ({ code: 255, stdout: "", stderr, missing: false });

const LINK = serverPairLinkText({ hostId: "remotehost", noisePub: "A".repeat(43), address: "127.0.0.1", port: 41234, code: "ABCDEFGH" });

/** A stand-in for `ssh -N -L`: listens on the local port, as the real forward would once up. */
const fakeTunnel = (args: readonly string[]): ChildProcess => {
  const local = Number(args[args.indexOf("-L") + 1]!.split(":")[1]);
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, { stderr: new PassThrough(), exitCode: null, kill: () => true });
  const s = createServer((c) => c.destroy()).listen(local, "127.0.0.1");
  servers.push(s);
  return child;
};

const service = (run: (args: readonly string[]) => SshRun, addServer = (_link: string) => Effect.succeed({ machineId: "remotehost" })) =>
  makeSshHostsService({
    dataDir: dataDir(),
    version: "1.2.3",
    home: HOME,
    env: {},
    fs: fsWith(CONFIG),
    addServer,
    run: async (args) => run(args),
    spawnTunnel: fakeTunnel,
    serverSource: async () => ({ source: { kind: "url", url: "https://example.com/s.tar.gz", sha256: "a".repeat(64) } }),
  });

describe("SSH hosts", () => {
  test("lists config hosts and known_hosts names without an entry; hashed lines are counted", () => {
    const s = service(() => ok(""));
    const list = s.list();
    expect(list.hosts.map((h) => [h.alias, h.source, h.state])).toEqual([
      ["build", "config", "not-connected"],
      ["old.example", "known-hosts", "not-connected"],
    ]);
    expect(list.hashedKnownHosts).toBe(1);
  });

  test("a changed host key fails clearly and is never retried around", async () => {
    const s = service(() => sshFailed("@@@\nWARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.\n"));
    const exit = await Effect.runPromiseExit(s.connect("build"));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(JSON.stringify(exit)).toContain("host-key-changed");
    expect(s.list().hosts[0]).toMatchObject({ state: "failed", failure: { reason: "host-key-changed" } });
  });

  test("an authentication failure says so", async () => {
    const s = service(() => sshFailed("ci@build.example: Permission denied (publickey)."));
    await Effect.runPromiseExit(s.connect("build"));
    expect(s.list().hosts[0]?.failure?.reason).toBe("auth-failed");
  });

  test("an unknown alias is not dialed", async () => {
    const calls: string[][] = [];
    const s = service((a) => (calls.push([...a]), ok("")));
    const exit = await Effect.runPromiseExit(s.connect("-oProxyCommand=evil"));
    expect(JSON.stringify(exit)).toContain("NotFound");
    expect(calls).toEqual([]);
  });

  test("no server release for the remote's CPU: unsupported", async () => {
    const s = service(() => ok("AFTERMATH os=Linux\nAFTERMATH arch=riscv64\nAFTERMATH node=/usr/bin/node\n"));
    await Effect.runPromiseExit(s.connect("build"));
    expect(s.list().hosts[0]?.failure?.reason).toBe("unsupported");
  });

  test("probe, install, start, tunnel, then this Mac is admitted through the tunnel's loopback port", async () => {
    const steps: string[] = [];
    let admittedWith = "";
    const s = service(
      (args) => {
        steps.push(args.at(-1)!);
        if (steps.length === 1) return ok("AFTERMATH os=Linux\nAFTERMATH arch=x86_64\nAFTERMATH node=/usr/bin/node\nAFTERMATH installed=1.0.0\n");
        if (steps.length === 2) return ok("AFTERMATH installed=1.2.3\n");
        return ok(`AFTERMATH directPort=41234\nAFTERMATH-PAIR-BEGIN\n${JSON.stringify({ state: "offer", link: LINK })}\nAFTERMATH-PAIR-END\n`);
      },
      (link) => {
        admittedWith = link;
        return Effect.succeed({ machineId: "remotehost" });
      },
    );
    const result = await Effect.runPromise(s.connect("build"));
    expect(result).toEqual({ machineId: "remotehost" });
    expect(steps).toEqual(["sh -s", "sh -s", "sh -s"]);
    // The pair link now names this Mac's end of the tunnel, never the remote's port.
    expect(admittedWith).toMatch(/a=127\.0\.0\.1%3A\d+/);
    expect(admittedWith).not.toContain("41234");
    expect(s.list().hosts[0]).toMatchObject({ state: "connected", machineId: "remotehost" });
    s.stop();
  });

  test("AFT-647: the row says how the server there runs; Remove lets go here and stops it there", async () => {
    const stdins: string[] = [];
    const s = makeSshHostsService({
      dataDir: dataDir(),
      version: "1.2.3",
      home: HOME,
      env: {},
      fs: fsWith(CONFIG),
      addServer: () => Effect.succeed({ machineId: "remotehost" }),
      run: async (_args, opts) => {
        stdins.push(String(opts.stdin ?? ""));
        if (stdins.length === 1) return ok("AFTERMATH os=Linux\nAFTERMATH arch=x86_64\nAFTERMATH node=/usr/bin/node\nAFTERMATH installed=1.2.3\n");
        if (stdins.length === 2)
          return ok(
            `AFTERMATH runsAs=until-restart\nAFTERMATH runsAsManager=systemd\nAFTERMATH runsAsNote=linger refused\nAFTERMATH directPort=41234\nAFTERMATH-PAIR-BEGIN\n${JSON.stringify({ state: "offer", link: LINK })}\nAFTERMATH-PAIR-END\n`,
          );
        return ok("AFTERMATH stopped=1\n");
      },
      spawnTunnel: fakeTunnel,
    });
    await Effect.runPromise(s.connect("build"));
    expect(s.list().hosts[0]?.runsAs).toEqual({ mode: "until-restart", manager: "systemd", note: "linger refused" });
    const removed = await Effect.runPromise(s.remove("build", true));
    expect(removed).toEqual({ machineId: "remotehost", stopped: true, detail: "" });
    expect(stdins.at(-1)).toContain("disable --now aftermath-ssh");
    expect(s.list().hosts[0]).toMatchObject({ state: "not-connected", machineId: null, runsAs: null });
    s.stop();
  });

  test("AFT-647: Remove leaving it running runs nothing there", async () => {
    const s = service(() => ok(""));
    const calls = (await Effect.runPromise(s.remove("build", false))).stopped;
    expect(calls).toBe(false);
  });

  test("a saved host whose machine was forgotten is dropped at start, not re-tunnelled", async () => {
    const dir = dataDir();
    writeFileSync(join(dir, "ssh-hosts.json"), JSON.stringify({ hosts: { build: { machineId: "gone", localPort: 50999 } } }));
    const calls: string[][] = [];
    const s = makeSshHostsService({
      dataDir: dir,
      version: "1.2.3",
      home: HOME,
      env: {},
      fs: fsWith(CONFIG),
      addServer: () => Effect.succeed({ machineId: "x" }),
      isPaired: async () => false,
      run: async (args) => (calls.push([...args]), ok("")),
      spawnTunnel: fakeTunnel,
    });
    expect(s.list().hosts[0]).toMatchObject({ state: "connecting", machineId: "gone" });
    s.resume();
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toEqual([]);
    expect(s.list().hosts[0]).toMatchObject({ state: "not-connected", machineId: null });
    expect(existsSync(join(dir, "ssh-hosts.json")) && JSON.parse(readFileSync(join(dir, "ssh-hosts.json"), "utf8")).hosts).toEqual({});
    s.stop();
  });

  const STARTED_CLAIMED = ok(`AFTERMATH directPort=41234\nAFTERMATH-PAIR-BEGIN\n${JSON.stringify({ state: "claimed" })}\nAFTERMATH-PAIR-END\n`);
  const PROBED = ok("AFTERMATH os=Linux\nAFTERMATH arch=x86_64\nAFTERMATH node=/usr/bin/node\nAFTERMATH installed=1.2.3\n");

  test("Forget, then Connect: the stale entry is dropped and the claimed server says how to pair again", async () => {
    const dir = dataDir();
    writeFileSync(join(dir, "ssh-hosts.json"), JSON.stringify({ hosts: { build: { machineId: "gone", localPort: 50998 } } }));
    let step = 0;
    const s = makeSshHostsService({
      dataDir: dir,
      version: "1.2.3",
      home: HOME,
      env: {},
      fs: fsWith(CONFIG),
      addServer: () => Effect.succeed({ machineId: "x" }),
      isPaired: async () => false,
      run: async () => (++step === 1 ? PROBED : STARTED_CLAIMED),
      spawnTunnel: fakeTunnel,
    });
    const exit = await Effect.runPromiseExit(s.connect("build"));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(s.list().hosts[0]).toMatchObject({ state: "failed", machineId: null, failure: { reason: "start-failed" } });
    expect(s.list().hosts[0]?.failure?.detail).toContain("aftermath pair --new");
    expect(s.list().hosts[0]?.failure?.detail).not.toContain("another account or Mac;");
    s.stop();
  });

  test("a saved local port another program listens on is not taken for the tunnel", async () => {
    const foreign = createServer((c) => c.destroy());
    servers.push(foreign);
    const port = await new Promise<number>((r) => foreign.listen(0, "127.0.0.1", () => r((foreign.address() as { port: number }).port)));
    const dir = dataDir();
    writeFileSync(join(dir, "ssh-hosts.json"), JSON.stringify({ hosts: { build: { machineId: "remotehost", localPort: port } } }));
    let step = 0;
    let spawned = 0;
    const s = makeSshHostsService({
      dataDir: dir,
      version: "1.2.3",
      home: HOME,
      env: {},
      fs: fsWith(CONFIG),
      addServer: () => Effect.succeed({ machineId: "remotehost" }),
      isPaired: async () => true,
      run: async () => (++step === 1 ? PROBED : STARTED_CLAIMED),
      spawnTunnel: (args) => (spawned++, fakeTunnel(args)),
    });
    const exit = await Effect.runPromiseExit(s.connect("build"));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(spawned).toBe(0);
    expect(s.list().hosts[0]).toMatchObject({ state: "failed", failure: { reason: "unreachable" } });
    expect(s.list().hosts[0]?.failure?.detail).toContain(`port ${port}`);
    s.stop();
  }, 10_000);
});
