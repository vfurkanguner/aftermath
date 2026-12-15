/**
 * The `aftermath` CLI for own servers (`packages/server/src/cli`, built to
 * `packages/server/dist/cli.js` beside `headless.js`), run as its user would: no Electron, each
 * test with its own temp HOME, settings file, data dir and ports. It checks what an owner relies on:
 * - `serve` makes the data dir, the secrets folder (0700) and the token (0600) on the first run,
 *   boots the real headless server and stops it with SIGTERM; it refuses a token on the command
 *   line and the unsafe setups the entry refuses;
 * - `status` and `pair` read the running server over loopback (never its logs): reach, version,
 *   the pair link the Mac parses, the claim code, the QR code, and `--new` for a new code;
 * - `doctor` checks and `--fix` tightens a loose secret file;
 * - `install.sh` installs a `file://` release and puts a working `aftermath` on PATH, and
 *   `update` says it is up to date.
 * The token never appears in anything the CLI prints. The same flow in the Docker image is the
 * CLI stage of `infra/cloud-host/smoke.sh` (cloud-1-headless.spec.ts, `AFTERMATH_E2E_DOCKER=1`).
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "@playwright/test";
import { repoRoot } from "./helpers/target";

const DIST = join(repoRoot, "packages/server/dist");
const CLI = join(DIST, "cli.js");
const BOOT_TIMEOUT_MS = 30_000;
const PAIR_LINK = /^aftermath:\/\/server\?h=[a-z2-7]+&k=[A-Za-z0-9_-]{43}&a=127\.0\.0\.1%3A\d+&c=[A-Z2-7]{8}$/;

/** A free loopback port. */
const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

interface Box {
  readonly root: string;
  readonly home: string;
  readonly dataDir: string;
  readonly secretsDir: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A fresh machine: its own HOME and settings file, none of the runner's `AFTERMATH_*` switches. */
const newBox = (): Box => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-cli-e2e-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("AFTERMATH_")) env[key] = value;
  }
  // The CLI never reads a real agent login here: `claude` is whatever the runner has, or none.
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: join(home, ".config"), AFTERMATH_CLI_CONFIG: join(home, ".config", "aftermath", "server.json") });
  const dataDir = join(home, ".aftermath");
  return { root, home, dataDir, secretsDir: join(dataDir, "secrets"), env };
};

const cli = (box: Box, args: ReadonlyArray<string>, extraEnv: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...box.env, ...extraEnv }, encoding: "utf8", timeout: 60_000 });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
};

interface Serving {
  readonly child: ChildProcess;
  readonly ready: { type: string; port?: number };
  readonly output: () => string;
  readonly exited: Promise<number | null>;
}

/** `aftermath serve …`: waits for the server's ready line (the entry's stdout, passed through). */
const serve = (box: Box, args: ReadonlyArray<string>): Promise<Serving> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, "serve", ...args], { env: box.env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let started = false;
    const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`no ready line within ${BOOT_TIMEOUT_MS} ms; stderr:\n${err}`));
    }, BOOT_TIMEOUT_MS);
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
      const newline = out.indexOf("\n");
      if (newline === -1 || started) return;
      started = true;
      clearTimeout(timer);
      resolve({ child, ready: JSON.parse(out.slice(0, newline)), output: () => out + err, exited });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

const stop = async (s: Serving): Promise<number | null> => {
  if (s.child.exitCode === null) s.child.kill("SIGTERM");
  return s.exited;
};

const modeOf = (path: string) => statSync(path).mode & 0o777;

/** Asks until `pair --json` answers an offer (the direct endpoint comes up just after ready). */
const pairOffer = async (box: Box, args: ReadonlyArray<string>) => {
  const until = Date.now() + 20_000;
  for (;;) {
    const r = cli(box, ["pair", "--json", ...args]);
    if (r.status === 0) {
      const offer = JSON.parse(r.stdout) as { state: string; link?: string; code?: string; expiresAt?: string };
      if (offer.state === "offer") return { offer, raw: r };
    }
    if (Date.now() > until) throw new Error(`no pair offer: ${r.stdout}\n${r.stderr}`);
    await new Promise((done) => setTimeout(done, 500));
  }
};

test.describe("Own servers: the aftermath CLI", () => {
  test.beforeAll(() => {
    expect(existsSync(CLI), "packages/server/dist/cli.js is built with the server").toBe(true);
    expect(existsSync(join(DIST, "headless.js"))).toBe(true);
  });

  test("serve makes the token on the first run; status and pair read the running server; SIGTERM stops it", async () => {
    test.setTimeout(120_000);
    const box = newBox();
    const port = await freePort();
    const directPort = await freePort();
    const settings = ["--data-dir", box.dataDir, "--port", String(port)];
    const running = await serve(box, [...settings, "--direct-port", String(directPort), "--public", `127.0.0.1:${directPort}`, "--auth-url", "https://auth.invalid"]);
    try {
      expect(running.ready, running.output()).toEqual({ type: "ready", port });
      // First run: the data dir, a 0700 secrets folder and a 64-hex token (0600), made by the CLI.
      expect(modeOf(box.secretsDir)).toBe(0o700);
      const tokenFile = join(box.secretsDir, "token");
      expect(modeOf(tokenFile)).toBe(0o600);
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      expect(running.output()).toContain("made the access token");

      // status: the server over loopback, and how clients reach it.
      const status = cli(box, ["status", "--json", ...settings]);
      expect(status.status, status.stderr).toBe(0);
      const report = JSON.parse(status.stdout);
      expect(report.server).toMatchObject({ health: "ready", port });
      expect(typeof report.server.version).toBe("string");
      expect(report.reach).toEqual({
        loopback: `127.0.0.1:${port}`,
        direct: { publicAddress: "127.0.0.1", publicPort: directPort, listenPort: directPort, tls: false, trustProxy: false, machineKind: "server" },
      });
      expect(report.pairedAccount).toBeNull();
      expect(["signed-in", "signed-out", "missing"]).toContain(report.agent);
      expect(report.disk.freeBytes).toBeGreaterThan(0);

      const text = cli(box, ["status", ...settings]);
      expect(text.stdout).toContain(`loopback 127.0.0.1:${port}`);
      expect(text.stdout).toContain(`direct endpoint 127.0.0.1:${directPort}`);
      expect(text.stdout).toContain("not paired (run: aftermath pair)");

      // pair: the running server's current offer (the same code it printed at start), not its logs.
      const { offer } = await pairOffer(box, settings);
      expect(offer.link).toMatch(PAIR_LINK);
      expect(offer.code).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
      expect(offer.link).toContain(`c=${offer.code!.replace("-", "")}`);
      expect(Date.parse(offer.expiresAt!)).toBeGreaterThan(Date.now());
      expect(running.output()).toContain(`claim code ${offer.code}`);
      // Asked again: the same offer.
      expect((await pairOffer(box, settings)).offer.code).toBe(offer.code);

      const shown = cli(box, ["pair", ...settings]);
      expect(shown.status).toBe(0);
      expect(shown.stdout).toContain("Machines → Add a machine → Own server");
      expect(shown.stdout).toContain(offer.link);
      expect(shown.stdout).toContain(`Claim code ${offer.code}`);
      // The terminal QR code: black on white half blocks.
      expect(shown.stdout).toContain("\x1b[30;47m");
      expect(shown.stdout).toMatch(/[▀▄█]/);

      // --new: a new code at once, and the server's offer is the new one from then on.
      const renewed = cli(box, ["pair", "--new", "--json", ...settings]);
      expect(renewed.status, renewed.stderr).toBe(0);
      const fresh = JSON.parse(renewed.stdout);
      expect(fresh.state).toBe("offer");
      expect(fresh.code).not.toBe(offer.code);
      expect((await pairOffer(box, settings)).offer.code).toBe(fresh.code);

      // The token is in nothing the CLI or the server printed.
      for (const r of [status, text, shown, renewed]) expect(r.stdout + r.stderr).not.toContain(token);
      expect(running.output()).not.toContain(token);
    } finally {
      expect(await stop(running)).toBe(0);
      expect(await fetch(`http://127.0.0.1:${port}/healthz`).then(() => "answered", () => "closed")).toBe("closed");
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  test("with the server stopped: status says so, pair says how to start it", () => {
    const box = newBox();
    try {
      const settings = ["--data-dir", box.dataDir, "--port", "1"];
      // The token (and folders) a first run makes, without starting anything.
      expect(cli(box, ["init", ...settings]).stdout).toContain("made the access token");
      const status = cli(box, ["status", ...settings]);
      expect(status.status).toBe(3);
      expect(status.stdout).toContain("server    not running");
      const pair = cli(box, ["pair", ...settings]);
      expect(pair.status).toBe(1);
      expect(pair.stderr).toContain("the server is not running on 127.0.0.1:1");
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  test("refuses a token on the command line and the unsafe setups the entry refuses", () => {
    const box = newBox();
    try {
      const onArgs = cli(box, ["serve", "--data-dir", box.dataDir, "--token", "x".repeat(64)]);
      expect(onArgs.status).toBe(1);
      expect(onArgs.stderr).toContain("never given on the command line");
      expect(onArgs.stderr).not.toContain("x".repeat(64));
      expect(existsSync(box.dataDir)).toBe(false);

      const relative = cli(box, ["serve", "--data-dir", "relative/dir"]);
      expect(relative.status).toBe(1);
      expect(relative.stderr).toContain("absolute");

      mkdirSync(box.secretsDir, { recursive: true });
      chmodSync(box.secretsDir, 0o755);
      const loose = cli(box, ["serve", "--data-dir", box.dataDir]);
      expect(loose.status).toBe(1);
      expect(loose.stderr).toContain("secrets-permissions");
      expect(existsSync(join(box.secretsDir, "token"))).toBe(false);

      const badPublic = cli(box, ["serve", "--data-dir", box.dataDir, "--direct-port", "8443"]);
      expect(badPublic.status).toBe(1);
      expect(badPublic.stderr).toContain("needs both --direct-port and --public");
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  test("doctor checks the machine; --fix tightens a loose secret file", () => {
    const box = newBox();
    try {
      const settings = ["--data-dir", box.dataDir, "--port", "1"];
      cli(box, ["init", ...settings]);
      const tokenFile = join(box.secretsDir, "token");
      chmodSync(tokenFile, 0o644);

      const before = cli(box, ["doctor", "--json", ...settings]);
      const checks = JSON.parse(before.stdout) as Array<{ name: string; level: string; detail: string; fixed?: string }>;
      expect(checks.map((c) => c.name)).toEqual(["git", "bubblewrap", "claude", "secrets", "database", "disk"]);
      expect(checks.find((c) => c.name === "secrets")).toMatchObject({ level: "fail", detail: expect.stringContaining("token is readable by others") });
      expect(checks.find((c) => c.name === "git")!.detail).toMatch(/git \d+\.\d+/);
      expect(before.status).toBe(1);

      const fixed = cli(box, ["doctor", "--fix", "--json", ...settings]);
      const after = JSON.parse(fixed.stdout) as Array<{ name: string; level: string; fixed?: string }>;
      expect(after.find((c) => c.name === "secrets")).toMatchObject({ level: "ok", fixed: expect.stringContaining("token → 600") });
      expect(modeOf(tokenFile)).toBe(0o600);

      const text = cli(box, ["doctor", ...settings]);
      expect(text.stdout).toMatch(/ok\s+secrets\s+folder 0700, files 0600/);
      expect(text.stdout + text.stderr).not.toContain(readFileSync(tokenFile, "utf8"));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  test("install.sh installs a release on PATH; update finds it up to date", () => {
    test.skip(process.platform === "win32", "install.sh is for Linux and macOS");
    const box = newBox();
    try {
      // A release made from the built server, served from file:// (as smoke.sh does in the image).
      const os = process.platform === "darwin" ? "darwin" : "linux";
      const arch = process.arch === "arm64" ? "arm64" : "x64";
      const stage = join(box.root, "stage");
      mkdirSync(stage, { recursive: true });
      cpSync(DIST, join(stage, "dist"), { recursive: true });
      writeFileSync(join(stage, "VERSION"), "0.0.0-e2e\n");
      const rel = join(box.root, "rel", "server-stable");
      mkdirSync(rel, { recursive: true });
      const file = `aftermath-server-${os}-${arch}.tar.gz`;
      expect(spawnSync("tar", ["-czf", join(rel, file), "-C", stage, "."]).status).toBe(0);
      const sha256 = createHash("sha256").update(readFileSync(join(rel, file))).digest("hex");
      writeFileSync(join(rel, "latest.json"), JSON.stringify({ version: "0.0.0-e2e", assets: { [`${os}-${arch}`]: { url: file, sha256 } } }));

      const installRoot = join(box.home, ".local", "share", "aftermath-cli");
      const bin = join(box.home, ".local", "bin");
      const env = {
        ...box.env,
        PATH: `${dirname(process.execPath)}${delimiter}${box.env.PATH ?? ""}`,
        AFTERMATH_RELEASE_URL: pathToFileURL(join(box.root, "rel")).toString(),
        AFTERMATH_INSTALL_ROOT: installRoot,
        AFTERMATH_BIN_DIR: bin,
      };
      const install = spawnSync("sh", [join(repoRoot, "infra/cloud-host/install.sh")], { env, encoding: "utf8", timeout: 120_000 });
      expect(install.status, install.stderr).toBe(0);
      expect(install.stdout).toContain("aftermath 0.0.0-e2e installed");
      expect(install.stdout).toContain("next: aftermath service install");
      expect(readlinkSync(join(installRoot, "current"))).toBe(join("versions", "0.0.0-e2e"));
      expect(modeOf(join(bin, "aftermath")) & 0o111).not.toBe(0);

      const run = (args: string[]) => spawnSync(join(bin, "aftermath"), args, { env: { ...box.env, AFTERMATH_RELEASE_URL: env.AFTERMATH_RELEASE_URL }, encoding: "utf8" });
      expect(run(["version"]).stdout.trim()).toBe("aftermath 0.0.0-e2e");
      expect(run(["--help"]).stdout).toContain("aftermath service install");
      const update = run(["update", "--yes"]);
      expect(update.status, update.stderr).toBe(0);
      expect(update.stdout).toContain("aftermath 0.0.0-e2e is up to date (stable)");

      // A tampered release is refused before anything changes.
      const manifest = JSON.parse(readFileSync(join(rel, "latest.json"), "utf8"));
      manifest.version = "0.0.1-e2e";
      manifest.assets[`${os}-${arch}`].sha256 = "0".repeat(64);
      writeFileSync(join(rel, "latest.json"), JSON.stringify(manifest));
      const tampered = run(["update", "--yes"]);
      expect(tampered.status).toBe(1);
      expect(tampered.stderr).toContain("SHA-256 does not match");
      expect(readlinkSync(join(installRoot, "current"))).toBe(join("versions", "0.0.0-e2e"));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  test("the CLI's unit tests pass (each command against a fake server and service manager)", () => {
    test.setTimeout(10 * 60_000);
    const vp = join(repoRoot, "node_modules", ".bin", "vp");
    test.skip(!existsSync(vp), "needs the workspace's vp (node_modules/.bin/vp)");
    // From the package dir: its vite config provides the server's virtual modules (see the server tests).
    const r = spawnSync(vp, ["test", "run", "--reporter=verbose", "src/cli", "src/machines/fake-cloud-host.test.ts"], {
      cwd: join(repoRoot, "packages/server"),
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: 10 * 60_000,
    });
    const output = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
    expect(r.status, output.slice(-6000)).toBe(0);
    // Every CLI test file ran: serve, service, status/pair/doctor/update (main), the server route, the guard, the QR code.
    for (const file of ["main.test.ts", "service.test.ts", "serve.test.ts", "route.test.ts", "guard.test.ts", "qr.test.ts", "fake-cloud-host.test.ts"]) {
      expect(output).toContain(file);
    }
    expect(output).not.toMatch(/\bfailed\b/);
  });
});

/** Docker reachable, and the owner asked for the image build (minutes). */
const dockerWanted = (): boolean =>
  process.env.AFTERMATH_E2E_DOCKER === "1" && spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;

test.describe("Own servers: the aftermath CLI in the Docker image", () => {
  test("smoke.sh: install → serve → status → pair → doctor in the container", () => {
    test.skip(!dockerWanted(), "needs Docker and AFTERMATH_E2E_DOCKER=1 (the image build takes minutes)");
    test.setTimeout(60 * 60_000);
    const r = spawnSync("sh", ["infra/cloud-host/smoke.sh"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    const output = `${r.stdout}\n${r.stderr}`;
    expect(r.status, output.slice(-6000)).toBe(0);
    expect(r.stdout).toContain("== the aftermath CLI: install → serve → status → pair → doctor");
    expect(r.stdout).toContain("aftermath 0.0.0-smoke installed");
    expect(r.stdout).toContain("Claim code ");
    expect(r.stdout).not.toContain("the token leaked");
    expect(r.stdout).toContain("== ok");
  });
});
