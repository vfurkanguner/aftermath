/**
 * Cloud 1: the Aftermath server runs headless (no Electron, no parentPort), as a Linux cloud host
 * runs it (`infra/cloud-host/Dockerfile`'s `node dist/headless.js`). Each test boots the built
 * `packages/server/dist/headless.js` with its own temp HOME, data dir and port, and checks what a
 * host relies on:
 * - it refuses to start without a data dir or an access token, or with loose secrets;
 * - one `ready` line on stdout, `GET /healthz` answers `ready` without the token, every other
 *   route still needs it;
 * - the secrets folder on the data volume (0700, files 0600) stands in for the Keychain, and the
 *   data key made on the first boot is kept for the next;
 * - SIGTERM stops it cleanly.
 * On Linux it also says whether bubblewrap (the suite sandbox) can run. The Docker image itself
 * (`infra/cloud-host/smoke.sh`) runs only with `AFTERMATH_E2E_DOCKER=1`: it builds for minutes.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { repoRoot } from "./helpers/target";

const HEADLESS = join(repoRoot, "packages/server/dist/headless.js");
const BOOT_TIMEOUT_MS = 20_000;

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

interface Volume {
  readonly root: string;
  readonly home: string;
  readonly dataDir: string;
  readonly secretsDir: string;
}

const newVolume = (): Volume => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-headless-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const dataDir = join(home, ".aftermath");
  return { root, home, dataDir, secretsDir: join(dataDir, "secrets") };
};

/** The token file a host's deploy writes (0600 in a 0700 folder). */
const writeToken = (volume: Volume, token: string): void => {
  mkdirSync(volume.secretsDir, { recursive: true, mode: 0o700 });
  chmodSync(volume.secretsDir, 0o700);
  writeFileSync(join(volume.secretsDir, "token"), token, { mode: 0o600 });
};

/** The env a host gives the entry: nothing of the runner's own `AFTERMATH_*` switches. */
const hostEnv = (volume: Volume, extra: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("AFTERMATH_")) env[key] = value;
  }
  return { ...env, HOME: volume.home, AFTERMATH_DATA_DIR: volume.dataDir, ...extra };
};

/** Runs the entry to its exit (a refusal): its stdout lines and exit code. */
const runToExit = (env: NodeJS.ProcessEnv) => {
  const r = spawnSync(process.execPath, [HEADLESS], { env, encoding: "utf8", timeout: BOOT_TIMEOUT_MS });
  const lines = r.stdout.split("\n").filter((l) => l.trim() !== "");
  return { status: r.status, lines: lines.map((l) => JSON.parse(l) as { type: string; message?: string; port?: number }), stderr: r.stderr };
};

interface Running {
  readonly child: ChildProcess;
  readonly ready: { type: string; port?: number; message?: string };
  readonly stderr: () => string;
  readonly exited: Promise<number | null>;
}

/** Starts the entry and waits for its first stdout line. */
const boot = (env: NodeJS.ProcessEnv): Promise<Running> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HEADLESS], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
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
      if (newline === -1) return;
      clearTimeout(timer);
      resolve({ child, ready: JSON.parse(out.slice(0, newline)), stderr: () => err, exited });
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

const stop = async (running: Running): Promise<number | null> => {
  if (running.child.exitCode === null) running.child.kill("SIGTERM");
  return running.exited;
};

const modeOf = (path: string) => statSync(path).mode & 0o777;

test.describe("Cloud 1: the headless server entry", () => {
  test.beforeAll(() => {
    expect(existsSync(HEADLESS), "packages/server/dist/headless.js is built with the server").toBe(true);
  });

  test("refuses to start without a data dir, without a token, or with loose secrets", () => {
    const volume = newVolume();
    try {
      const noDataDir = runToExit({ ...hostEnv(volume, {}), AFTERMATH_DATA_DIR: "" });
      expect(noDataDir.status).toBe(1);
      expect(noDataDir.lines).toEqual([{ type: "failed", message: expect.stringMatching(/^no-data-dir:/) }]);

      const noToken = runToExit(hostEnv(volume, {}));
      expect(noToken.status).toBe(1);
      expect(noToken.lines).toEqual([{ type: "failed", message: expect.stringMatching(/^no-token:/) }]);

      const shortToken = runToExit(hostEnv(volume, { AFTERMATH_TOKEN: "short" }));
      expect(shortToken.status).toBe(1);
      expect(shortToken.lines[0]?.message).toMatch(/^token-short:/);
      // A refusal never echoes a secret.
      expect(JSON.stringify(shortToken.lines) + shortToken.stderr).not.toContain('"short"');

      chmodSync(volume.secretsDir, 0o755);
      const loose = runToExit(hostEnv(volume, { AFTERMATH_TOKEN: randomBytes(32).toString("hex") }));
      expect(loose.status).toBe(1);
      expect(loose.lines[0]?.message).toMatch(/^secrets-permissions:/);
    } finally {
      rmSync(volume.root, { recursive: true, force: true });
    }
  });

  test("boots from the token file: ready, /healthz without the token, every other route guarded, SIGTERM stops it", async () => {
    const volume = newVolume();
    const token = randomBytes(32).toString("hex");
    writeToken(volume, token);
    const port = await freePort();
    const running = await boot(hostEnv(volume, { AFTERMATH_PORT: String(port) }));
    try {
      expect(running.ready, running.stderr()).toEqual({ type: "ready", port });

      const health = await fetch(`http://127.0.0.1:${port}/healthz`);
      expect(health.status).toBe(200);
      expect(health.headers.get("cache-control")).toBe("no-store");
      expect(await health.json()).toEqual({ status: "ready" });

      // The token guard is unchanged for everything else.
      expect((await fetch(`http://127.0.0.1:${port}/rpc`)).status).toBe(401);
      expect((await fetch(`http://127.0.0.1:${port}/rpc?token=${"0".repeat(64)}`)).status).toBe(401);
      // Logs never carry the token.
      expect(running.stderr()).not.toContain(token);

      // The Keychain's stand-in: a 0700 folder, 0600 files, a 32-byte data key made on first boot.
      expect(modeOf(volume.secretsDir)).toBe(0o700);
      expect(modeOf(join(volume.secretsDir, "data-key"))).toBe(0o600);
      expect(Buffer.from(readFileSync(join(volume.secretsDir, "data-key"), "utf8").trim(), "base64")).toHaveLength(32);
      expect(running.stderr()).toContain("secrets: made a new data key");
      // The data dir is marked as the packaged profile's (every test switch inert).
      expect(readFileSync(join(volume.dataDir, ".aftermath-profile"), "utf8").trim()).toBe("packaged");

      if (process.platform === "linux") {
        // The suite sandbox's readiness is said once at boot (ready, or why not).
        expect(running.stderr()).toMatch(/sandbox: bubblewrap (ready|cannot run here)/);
      } else {
        expect(running.stderr()).not.toContain("bubblewrap");
      }
    } finally {
      const code = await stop(running);
      expect(code).toBe(0);
      expect(await fetch(`http://127.0.0.1:${port}/healthz`).then(() => "answered", () => "closed")).toBe("closed");
      rmSync(volume.root, { recursive: true, force: true });
    }
  });

  test("a second boot of the same volume keeps its data key; AFTERMATH_TOKEN is not passed on", async () => {
    const volume = newVolume();
    const token = randomBytes(32).toString("hex");
    try {
      const first = await boot(hostEnv(volume, { AFTERMATH_TOKEN: token, AFTERMATH_PORT: String(await freePort()) }));
      expect(first.ready.type, first.stderr()).toBe("ready");
      await stop(first);
      const key = readFileSync(join(volume.secretsDir, "data-key"), "utf8");

      const port = await freePort();
      const second = await boot(hostEnv(volume, { AFTERMATH_TOKEN: token, AFTERMATH_PORT: String(port) }));
      try {
        expect(second.ready).toEqual({ type: "ready", port });
        expect(readFileSync(join(volume.secretsDir, "data-key"), "utf8")).toBe(key);
        expect(second.stderr()).not.toContain("made a new data key");
        // The env token works as the file one would, and is never written to the volume.
        expect(existsSync(join(volume.secretsDir, "token"))).toBe(false);
        expect((await fetch(`http://127.0.0.1:${port}/healthz`)).status).toBe(200);
      } finally {
        expect(await stop(second)).toBe(0);
      }
    } finally {
      rmSync(volume.root, { recursive: true, force: true });
    }
  });
});

/** Docker reachable, and the owner asked for the image build (minutes). */
const dockerWanted = (): boolean =>
  process.env.AFTERMATH_E2E_DOCKER === "1" && spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8" }).status === 0;

test.describe("Cloud 1: the Docker image", () => {
  test("smoke.sh: build, Linux unit tests under real bubblewrap, headless boot, /healthz, claude and git", () => {
    test.skip(!dockerWanted(), "needs Docker and AFTERMATH_E2E_DOCKER=1 (the image build takes minutes)");
    test.setTimeout(60 * 60_000);
    const r = spawnSync("sh", ["infra/cloud-host/smoke.sh"], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    expect(r.status, `${r.stdout.slice(-4000)}\n${r.stderr.slice(-4000)}`).toBe(0);
    expect(r.stdout).toContain("sandbox: bubblewrap ready");
    expect(r.stdout).toContain("== ok");
  });
});
