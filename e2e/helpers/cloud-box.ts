import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FakeIssuer } from "./fake-oidc";
import { FIXTURES_DIR } from "./project";
import { repoRoot } from "./target";

/*
 * A cloud host that really runs: the server a host's image runs, with the environment and the control
 * token a host's first boot gives it, its own HOME, data dir and ports. The dev entry
 * (`standalone.js`) stands in for `headless.js`, which takes no test switches: agents are scripted, and
 * `claude auth login` is played by a stand-in script. It reports to the fake issuer (`controlToken`),
 * which then lists it in its owner's directory.
 */

const SERVER = join(repoRoot, "packages/server/dist/standalone.js");
const LOGIN = resolve(import.meta.dirname, "../fixtures/bin/fake-claude-login.sh");
const BOOT_TIMEOUT_MS = 30_000;

/** The code `fake-claude-login.sh` takes. */
export const LOGIN_CODE = "e2e-code";

/** A free loopback port. */
export const freePort = (): Promise<number> =>
  new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => ok(port));
    });
  });

/** `gh` whose sign-in is a file in its HOME (`AFTERMATH_TEST_GH_BIN`); GitHub itself is not asked. */
export const fakeGh = (): string => {
  const bin = join(mkdtempSync(join(tmpdir(), "aftermath-gh-")), "gh");
  const script = `#!/bin/sh
f="$HOME/gh-token"
case "$1 $2" in
  "auth token") [ -f "$f" ] && cat "$f" || { echo "gh auth login" >&2; exit 1; } ;;
  "auth login") cat > "$f" ;;
  "auth logout") rm "$f" ;;
  "config get") echo ada ;;
esac
`;
  writeFileSync(bin, script, { mode: 0o755 });
  return bin;
};

export interface CloudBox {
  readonly home: string;
  readonly output: () => string;
  /** It answers nothing while `asleep`. */
  readonly freeze: (asleep: boolean) => void;
  readonly stop: () => Promise<void>;
}

export const startCloudBox = async (issuer: FakeIssuer, hostId: string, gh?: string, /** What its scripted agent does. */ fixtures = FIXTURES_DIR, /** More of its environment, and what lies in its home. */ more: { readonly env?: Record<string, string>; readonly gitconfig?: string } = {}): Promise<CloudBox> => {
  const root = mkdtempSync(join(tmpdir(), "aftermath-cloud-box-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  if (more.gitconfig !== undefined) writeFileSync(join(home, ".gitconfig"), more.gitconfig);
  const port = await freePort();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("AFTERMATH_")) env[key] = value;
  Object.assign(env, {
    HOME: home,
    AFTERMATH_DATA_DIR: join(root, "data"),
    ...(gh === undefined ? {} : { AFTERMATH_TEST_GH_BIN: gh }),
    AFTERMATH_TOKEN: randomBytes(32).toString("hex"),
    AFTERMATH_TEST_DATA_KEY: randomBytes(32).toString("base64"),
    AFTERMATH_PORT: String(await freePort()),
    AFTERMATH_MACHINE_KIND: "cloud",
    AFTERMATH_HOST_ID: hostId,
    AFTERMATH_AUTH_URL: issuer.authUrl,
    AFTERMATH_CONTROL_TOKEN: issuer.controlToken(hostId, `wss://127.0.0.1:${port}/noise?kind=cloud`),
    AFTERMATH_DIRECT_PORT: String(port),
    AFTERMATH_DIRECT_PUBLIC: `127.0.0.1:${port}`,
    AFTERMATH_DIRECT_HOST: "127.0.0.1",
    AFTERMATH_TEST_SCRIPTED_AGENT: fixtures,
    AFTERMATH_TEST_ACCOUNT_CLI: LOGIN,
    ...more.env,
  });
  const child: ChildProcess = spawn(process.execPath, [SERVER], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  await new Promise<void>((ok, fail) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new Error(`the cloud host said nothing within ${BOOT_TIMEOUT_MS} ms:\n${output}`));
    }, BOOT_TIMEOUT_MS);
    child.stderr!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    child.stdout!.on("data", (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (!output.includes('"ready"')) return;
      clearTimeout(timer);
      ok();
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`the cloud host ended (${code}):\n${output}`));
    });
  });
  return {
    home,
    output: () => output,
    freeze: (asleep) => void child.kill(asleep ? "SIGSTOP" : "SIGCONT"),
    stop: async () => {
      child.kill("SIGCONT");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await exited;
      rmSync(root, { recursive: true, force: true });
    },
  };
};
