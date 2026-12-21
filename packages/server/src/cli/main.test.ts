import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { type Deps, runCli } from "./main.js";
import type { ServiceManager, ServiceState } from "./service.js";
import { fakeFetch, fakeServer, fakeSystem, type FakeSystem } from "../test-support/cli-fakes.js";

const TOKEN = "f".repeat(64);
let home: string;
let dataDir: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "aftermath-cli-main-"));
  dataDir = join(home, "data");
  mkdirSync(join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dataDir, "secrets", "token"), TOKEN, { mode: 0o600 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const fakeManager = (state: ServiceState = { installed: true, running: true, kind: "fake unit" }) => {
  const log: string[] = [];
  const m: ServiceManager = {
    kind: state.kind,
    install: () => void log.push("install"),
    state: () => state,
    restart: () => void log.push("restart"),
    uninstall: () => void log.push("uninstall"),
  };
  return { m, log };
};

const deps = (sys: FakeSystem, extra: Partial<Deps> = {}): Deps => ({ sys, selfPath: "/x/dist/cli.js", node: "/usr/bin/node", arch: "x64", ...extra });
const env = () => ({ AFTERMATH_DATA_DIR: dataDir, XDG_CONFIG_HOME: join(home, "cfg") });

describe("aftermath status", () => {
  it("reads the server over loopback with the token as a Bearer header, and shows reach, account, agent and disk", async () => {
    const server = fakeServer(TOKEN);
    server.status = {
      ...server.status,
      direct: { publicAddress: "box.example.com", publicPort: 443, listenPort: 8443, tls: false, trustProxy: true, machineKind: "server" },
      pairedAccount: { name: "Ada", email: "ada@example.com" },
    };
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server), answer: (f) => (f === "claude" ? { status: 0, stdout: '{"email":"secret@example.com"}' } : undefined) });
    expect(await runCli(["status"], deps(sys))).toBe(0);
    const text = sys.stdout.join("\n");
    expect(text).toContain("ready, version 1.2.3");
    expect(text).toContain("direct endpoint box.example.com:443 (listening on 8443)");
    expect(text).toContain("TLS off here: a TLS proxy in front terminates it, proxy trusted");
    expect(text).toContain("Ada <ada@example.com>");
    expect(text).toContain("Claude Code signed in");
    expect(text).toMatch(/disk\s+\S+ [GM]B free/);
    // The agent CLI's own output (its identity) is never printed.
    expect(text).not.toContain("secret@example.com");
    expect(server.requests.every((r) => !r.url.includes(TOKEN))).toBe(true);
    expect(server.requests.find((r) => r.url.endsWith("/cli/status"))?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("answers JSON with --json, and exit 3 with the server down", async () => {
    const server = fakeServer(TOKEN);
    server.health = "down";
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server), answer: (f) => (f === "claude" ? { status: null, error: "ENOENT" } : undefined) });
    expect(await runCli(["status", "--json"], deps(sys))).toBe(3);
    const report = JSON.parse(sys.stdout.join("\n"));
    expect(report.server.health).toBe("down");
    expect(report.agent).toBe("missing");
    expect(report.reach.loopback).toBe("127.0.0.1:4780");
  });

  it("a `claude auth status` that times out is not reported as a missing CLI", async () => {
    const server = fakeServer(TOKEN);
    server.health = "down";
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server), answer: (f) => (f === "claude" ? { status: null, error: "ETIMEDOUT" } : undefined) });
    await runCli(["status"], deps(sys));
    const text = sys.stdout.join("\n");
    expect(text).toContain("Claude Code did not answer");
    expect(text).not.toContain("not found");
  });
});

describe("aftermath pair", () => {
  it("prints the server's current link, code and a QR code; --new asks for a new code", async () => {
    const server = fakeServer(TOKEN);
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server) });
    expect(await runCli(["pair"], deps(sys))).toBe(0);
    const text = sys.stdout.join("\n");
    expect(text).toContain("aftermath://server?h=x&k=y&a=box&c=ABCDEFGH");
    expect(text).toContain("Claim code ABCD-EFGH");
    expect(text).toContain("\x1b[30;47m");
    const sys2 = fakeSystem({ home, env: env(), fetch: fakeFetch(server) });
    expect(await runCli(["pair", "--new", "--json"], deps(sys2))).toBe(0);
    expect(JSON.parse(sys2.stdout.join("\n")).code).toBe("NEWC-ODE2");
    expect(server.requests.at(-1)?.method).toBe("POST");
  });

  it("says so when the server has no direct endpoint", async () => {
    const server = fakeServer(TOKEN);
    server.offer = { state: "no-endpoint", message: "no direct endpoint: set it" };
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server) });
    expect(await runCli(["pair"], deps(sys))).toBe(1);
    expect(sys.stderr.join("\n")).toContain("no direct endpoint");
  });

  it("refuses a token readable by others instead of using it", async () => {
    chmodSync(join(dataDir, "secrets", "token"), 0o644);
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(fakeServer(TOKEN)) });
    expect(await runCli(["pair"], deps(sys))).toBe(1);
    expect(sys.stderr.join("\n")).toContain("secrets-permissions");
  });
});

describe("aftermath doctor", () => {
  it("checks git, bubblewrap, claude, secrets, database and disk", async () => {
    const sys = fakeSystem({
      home,
      env: env(),
      answer: (f) => (f === "git" ? { stdout: "git version 2.45.1\n" } : f === "bwrap" ? { status: 0, stdout: "bubblewrap 0.11.0" } : f === "claude" ? { stdout: "2.1.0" } : undefined),
    });
    expect(await runCli(["doctor", "--json"], deps(sys))).toBe(1);
    const checks = JSON.parse(sys.stdout.join("\n")) as Array<{ name: string; level: string; detail: string }>;
    expect(checks.map((c) => c.name)).toEqual(["git", "bubblewrap", "claude", "secrets", "database", "disk"]);
    expect(checks[0]).toMatchObject({ level: "fail", detail: expect.stringContaining("2.46") });
    expect(checks[1]!.level).toBe("ok");
    expect(checks[3]!.level).toBe("ok");
  });

  it("--fix tightens loose secrets and VACUUMs a stopped server's database", async () => {
    chmodSync(join(dataDir, "secrets"), 0o755);
    writeFileSync(join(dataDir, "secrets", "data-key"), "k", { mode: 0o644 });
    writeFileSync(join(dataDir, "aftermath.db"), "x");
    const vacuumed: string[] = [];
    const sys = fakeSystem({ home, env: env(), answer: (f) => (f === "git" ? { stdout: "git version 2.47.0" } : undefined) });
    await runCli(["doctor", "--fix", "--json"], deps(sys, { vacuum: async (p) => void vacuumed.push(p) }));
    const checks = JSON.parse(sys.stdout.join("\n")) as Array<{ name: string; level: string; fixed?: string }>;
    expect(statSync(join(dataDir, "secrets")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dataDir, "secrets", "data-key")).mode & 0o777).toBe(0o600);
    expect(checks.find((c) => c.name === "secrets")).toMatchObject({ level: "ok", fixed: expect.stringContaining("data-key") });
    expect(vacuumed).toEqual([join(dataDir, "aftermath.db")]);
  });

  it("--fix never VACUUMs under a running server", async () => {
    writeFileSync(join(dataDir, "aftermath.db"), "x");
    const vacuumed: string[] = [];
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(fakeServer(TOKEN)) });
    await runCli(["doctor", "--fix", "--json"], deps(sys, { vacuum: async (p) => void vacuumed.push(p) }));
    expect(vacuumed).toEqual([]);
    expect(sys.stdout.join("\n")).toContain("stop the server first");
  });
});

describe("aftermath service", () => {
  it("install saves the settings (no secret), makes the token and installs; restart/status/uninstall use the manager", async () => {
    rmSync(join(dataDir, "secrets"), { recursive: true });
    const { m, log } = fakeManager();
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(fakeServer(TOKEN)) });
    const d = deps(sys, { manager: () => m });
    expect(await runCli(["service", "install", "--direct-port", "8443", "--public", "box.example.com", "--trust-proxy"], d)).toBe(0);
    const saved = readFileSync(join(home, "cfg", "aftermath", "server.json"), "utf8");
    expect(JSON.parse(saved)).toMatchObject({ mode: "native", dataDir, direct: { port: 8443, public: "box.example.com", trustProxy: true } });
    expect(saved).not.toMatch(/[0-9a-f]{64}/);
    expect(existsSync(join(dataDir, "secrets", "token"))).toBe(true);
    expect(sys.stdout.join("\n")).toContain("next: aftermath pair");
    expect(await runCli(["service", "restart"], d)).toBe(0);
    expect(await runCli(["service", "uninstall"], d)).toBe(0);
    expect(log).toEqual(["install", "restart", "uninstall"]);
  });

  it("status shows running, health, version, port and paired", async () => {
    const server = fakeServer(TOKEN);
    const { m } = fakeManager();
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(server) });
    const d = deps(sys, { manager: () => m });
    await runCli(["service", "install"], d);
    sys.stdout.length = 0;
    expect(await runCli(["service", "status", "--json"], d)).toBe(0);
    expect(JSON.parse(sys.stdout.join("\n"))).toEqual({ service: { installed: true, running: true, kind: "fake unit" }, health: "ready", version: "1.2.3", port: 4780, paired: false });
  });

  it("a Docker service's status, pair and doctor run inside its container", async () => {
    const { m } = fakeManager({ installed: true, running: true, kind: "docker container aftermath" });
    const sys = fakeSystem({ home, env: env() });
    const d = deps(sys, { manager: () => m });
    await runCli(["service", "install", "--docker"], d);
    await runCli(["pair", "--new"], d);
    await runCli(["doctor"], d);
    expect(sys.interactive.map((c) => [c.file, ...c.args].join(" "))).toEqual([
      "docker exec aftermath node /opt/aftermath/dist/cli.js pair --new",
      "docker exec aftermath node /opt/aftermath/dist/cli.js doctor",
    ]);
  });
});

describe("aftermath service --system", () => {
  it("later commands find the system unit's settings, and send root to the service user for its token", async () => {
    const systemConfig = join(home, "etc", "aftermath", "server.json");
    const { m, log } = fakeManager({ installed: true, running: true, kind: "systemd system unit" });
    let installedWith: { scope: string; dataDir: string; user: string | undefined } | undefined;
    const manager: Deps["manager"] = (s, _l, u) => ((installedWith = { scope: s.scope, dataDir: s.dataDir, user: u }), m);
    // Root (sudo): its own home has no settings file.
    const rootEnv = { XDG_CONFIG_HOME: join(home, "root-cfg"), SUDO_USER: "svc" };
    const root = fakeSystem({ home, env: rootEnv, uid: 0, fetch: fakeFetch(fakeServer(TOKEN)) });
    const asRoot = deps(root, { manager, systemConfig });
    expect(await runCli(["service", "install", "--system", "--data-dir", dataDir, "--direct-port", "8443", "--public", "box.example.com"], asRoot)).toBe(0);
    expect(statSync(systemConfig).mode & 0o777).toBe(0o644);
    expect(JSON.parse(readFileSync(systemConfig, "utf8"))).toMatchObject({ scope: "system", serviceUser: "svc", dataDir });
    expect(root.calls.map((c) => [c.file, ...c.args].join(" "))).toContain(`install -d -o svc -m 700 ${dataDir}`);

    // Every later command reads it back (no AFTERMATH_CLI_CONFIG by hand).
    expect(await runCli(["service", "restart"], asRoot)).toBe(0);
    expect(await runCli(["service", "status", "--json"], asRoot)).toBe(0);
    expect(installedWith).toEqual({ scope: "system", dataDir, user: "svc" });
    expect(await runCli(["service", "uninstall"], asRoot)).toBe(0);
    expect(log).toEqual(["install", "restart", "uninstall"]);

    // pair as root: the token is the service user's, so the CLI says how to run it.
    expect(await runCli(["pair"], asRoot)).toBe(1);
    expect(root.stderr.join("\n")).toContain("sudo -u svc aftermath pair");

    // As the service user (no settings file of its own) pair and status work against the system settings.
    const svc = fakeSystem({ home, env: { XDG_CONFIG_HOME: join(home, "svc-cfg") }, fetch: fakeFetch(fakeServer(TOKEN)) });
    expect(await runCli(["pair", "--no-qr"], deps(svc, { systemConfig }))).toBe(0);
    expect(svc.stdout.join("\n")).toContain("Claim code ABCD-EFGH");
    expect(await runCli(["status", "--json"], deps(svc, { systemConfig, manager }))).toBe(0);
    expect(JSON.parse(svc.stdout.at(-1)!).reach.loopback).toBe("127.0.0.1:4780");
  });

  it("a user's own settings file still wins over the system one", async () => {
    const systemConfig = join(home, "etc", "server.json");
    mkdirSync(join(home, "etc"));
    writeFileSync(systemConfig, JSON.stringify({ port: 4999 }));
    const sys = fakeSystem({ home, env: env(), fetch: fakeFetch(fakeServer(TOKEN)) });
    await runCli(["status", "--json"], deps(sys, { systemConfig }));
    expect(JSON.parse(sys.stdout.at(-1)!).server.port).toBe(4999);
    sys.stdout.length = 0;
    await runCli(["service", "install"], deps(sys, { systemConfig, manager: () => fakeManager().m }));
    await runCli(["status", "--json"], deps(sys, { systemConfig }));
    expect(JSON.parse(sys.stdout.at(-1)!).server.port).toBe(4780);
  });
});

describe("aftermath flags", () => {
  it("never takes a token on the command line", async () => {
    const sys = fakeSystem({ home, env: env() });
    expect(await runCli(["serve", "--token", "abc"], deps(sys))).toBe(1);
    expect(sys.stderr.join("\n")).toContain("never given on the command line");
    expect(sys.stderr.join("\n")).not.toContain("abc");
  });

  it("serve hands the server the prepared env and its exit code", async () => {
    const sys = fakeSystem({ home, env: env() });
    let seen: NodeJS.ProcessEnv | undefined;
    const code = await runCli(["serve", "--port", "4999"], deps(sys, { runServer: async (p) => ((seen = p.env), 7) }));
    expect(code).toBe(7);
    expect(seen).toMatchObject({ AFTERMATH_DATA_DIR: dataDir, AFTERMATH_PORT: "4999" });
  });
});

describe("aftermath update", () => {
  const release = (version: string) => {
    const rel = join(home, "rel");
    const stage = join(home, "stage");
    mkdirSync(join(stage, "dist"), { recursive: true });
    writeFileSync(join(stage, "dist", "cli.js"), "// cli");
    writeFileSync(join(stage, "VERSION"), version);
    mkdirSync(join(rel, "server-stable"), { recursive: true });
    const tarball = join(rel, "server-stable", "aftermath-server-linux-x64.tar.gz");
    expect(spawnSync("tar", ["-czf", tarball, "-C", stage, "."]).status).toBe(0);
    const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
    writeFileSync(join(rel, "server-stable", "latest.json"), JSON.stringify({ version, assets: { "linux-x64": { url: "aftermath-server-linux-x64.tar.gz", sha256 } } }));
    return pathToFileURL(rel).toString();
  };

  it("checks the SHA-256, switches current to the new version and restarts the service", async () => {
    const root = join(home, "install");
    mkdirSync(root);
    const { m, log } = fakeManager();
    const sys = fakeSystem({
      home,
      env: { ...env(), AFTERMATH_INSTALL_ROOT: root, AFTERMATH_RELEASE_URL: release("2.0.0") },
      answer: (f, a) => (f === "tar" ? { status: spawnSync("tar", [...a]).status } : undefined),
    });
    const d = deps(sys, { manager: () => m });
    await runCli(["service", "install"], d);
    expect(await runCli(["update", "--yes"], d)).toBe(0);
    expect(readlinkSync(join(root, "current"))).toBe(join("versions", "2.0.0"));
    expect(readFileSync(join(root, "current", "VERSION"), "utf8")).toBe("2.0.0");
    expect(log).toEqual(["install", "restart"]);
    expect(await runCli(["update", "--yes"], d)).toBe(0);
    expect(sys.stdout.at(-1)).toContain("up to date");
  });

  it("refuses without --yes when there is no terminal, and on a bad checksum", async () => {
    const root = join(home, "install");
    mkdirSync(root);
    const url = release("2.0.0");
    const sys = fakeSystem({ home, env: { ...env(), AFTERMATH_INSTALL_ROOT: root, AFTERMATH_RELEASE_URL: url }, confirm: undefined });
    expect(await runCli(["update"], deps(sys))).toBe(1);
    expect(sys.stderr.join("\n")).toContain("--yes");
    const manifest = join(home, "rel", "server-stable", "latest.json");
    const m = JSON.parse(readFileSync(manifest, "utf8"));
    m.assets["linux-x64"].sha256 = "0".repeat(64);
    writeFileSync(manifest, JSON.stringify(m));
    expect(await runCli(["update", "--yes"], deps(sys))).toBe(1);
    expect(sys.stderr.join("\n")).toContain("SHA-256");
    expect(existsSync(join(root, "current"))).toBe(false);
  });

  it("Docker: pulls the channel's tag of a registry image and recreates the container", async () => {
    const { m } = fakeManager();
    const sys = fakeSystem({ home, env: env() });
    const d = deps(sys, { manager: () => m });
    await runCli(["service", "install", "--docker", "--image", "ghcr.io/acme/aftermath-host"], d);
    expect(await runCli(["update", "--yes", "--channel", "beta"], d)).toBe(0);
    const lines = sys.calls.map((c) => [c.file, ...c.args].join(" "));
    expect(lines).toContain("docker pull ghcr.io/acme/aftermath-host:beta");
    expect(lines.some((l) => l.startsWith("docker run -d --name aftermath") && l.endsWith("ghcr.io/acme/aftermath-host:beta"))).toBe(true);
  });
});
