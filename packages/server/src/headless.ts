import { spawnSync } from "node:child_process";
import { runEntry } from "./boot.js";
import { setSecretsRoot } from "./sandbox/policy.js";
import { bwrapWorks } from "./sandbox/suite-sandbox.js";
import { TOKEN_ENV } from "./config.js";
import { CONTROL_TOKEN_ENV, CONTROL_TOKEN_FILE, takeControlToken } from "./cloud-host/control-token.js";
import { headlessLaunchOf } from "./headless/launch.js";
import { listeningPorts } from "./headless-shell/addresses.js";
import { findBrowser } from "./headless-shell/find-browser.js";
import { withHeadlessShell } from "./headless-shell/port.js";
import { makeHeadlessShell } from "./headless-shell/shell.js";
import { connectLocalPort } from "./ports/local-connect.js";
import { loadHeadlessSecrets, makeHeadlessShellPort, readSecret, SecretsError } from "./headless/secrets-dir.js";

/*
 * Cloud 1: the production headless entry (a Linux host, a Docker image; no Electron, no screen).
 * Settings come from the environment (`headless/launch.ts`), secrets from the secrets folder on
 * the data volume (`headless/secrets-dir.ts`), the token from `AFTERMATH_TOKEN` or that folder.
 * It runs with the packaged profile: every test switch inert, the data dir's marker checked.
 * It refuses to start (exit 1, one `failed` line) without a data dir or an access token, or with
 * a secrets folder others can read. SERVER_READY goes to stdout as one JSON line; logs to stderr.
 * The agents' browser tools, PDFs and pictures are a headless Chromium's, when the host has one
 * (`headless-shell/`).
 * `GET /healthz` answers `ready` once the boot is done.
 */

const EXIT_FAILED = 1;

const writeLine = (message: unknown): Promise<void> =>
  new Promise<void>((resolve) => {
    process.stdout.write(`${JSON.stringify(message)}\n`, () => resolve());
  });

const envToken = process.env[TOKEN_ENV];
delete process.env[TOKEN_ENV];
// Cloud 3: a managed host's control token, out of the environment before anything starts (read
// from the secrets folder below when the host's first boot wrote it there).
const controlEnv: NodeJS.ProcessEnv = { [CONTROL_TOKEN_ENV]: process.env[CONTROL_TOKEN_ENV] };
delete process.env[CONTROL_TOKEN_ENV];

const refuse = (message: string): void => {
  void writeLine({ type: "failed", message }).finally(() => process.exit(EXIT_FAILED));
};

const launch = headlessLaunchOf(process.env);
if (!launch.ok) {
  refuse(launch.message);
} else {
  let secrets;
  try {
    secrets = loadHeadlessSecrets(launch.launch.secretsDir, envToken);
  } catch (error) {
    refuse(error instanceof SecretsError ? error.message : "secrets-unreadable: the secrets folder could not be read");
  }
  if (secrets !== undefined) {
    // Wherever it lies, no sandboxed agent command or suite may read it.
    setSecretsRoot(launch.launch.secretsDir);
    takeControlToken(controlEnv, () => {
      try {
        return readSecret(launch.launch.secretsDir, CONTROL_TOKEN_FILE);
      } catch (error) {
        // A control token others could read is not used (no heartbeat: the host never sleeps).
        console.error(`[server] cloud: control token not used (${error instanceof SecretsError ? error.message : "unreadable"})`);
        return undefined;
      }
    });
    if (secrets.madeDataKey) console.error("[server] secrets: made a new data key (first boot of this volume)");
    if (process.platform === "linux") {
      const works = bwrapWorks((file, args) => spawnSync(file, [...args], { stdio: "ignore", timeout: 10_000 }));
      console.error(
        works
          ? "[server] sandbox: bubblewrap ready"
          : "[server] sandbox: bubblewrap cannot run here (missing, or user namespaces refused); sandboxed card runs will fail",
      );
    }
    const browserPath = findBrowser(process.env);
    console.error(browserPath === undefined ? "[server] browser: none on this host; no browser tools, PDFs or pictures" : "[server] browser: Chromium found; it starts on first use");
    const port = makeHeadlessShellPort(launch.launch.secretsDir);
    const serverPort = launch.launch.port;
    // Its public endpoint is this server too, whether or not it listens yet.
    const directPort = Number(process.env.AFTERMATH_DIRECT_PORT ?? "");
    const ownPorts = () => new Set([directPort, ...listeningPorts()]);
    runEntry(
      {
        token: secrets.token,
        port: launch.launch.port,
        dataDir: launch.launch.dataDir,
        profile: "packaged",
        dataKey: secrets.dataKey,
        ...(secrets.accountToken === undefined ? {} : { accountToken: secrets.accountToken }),
        ...(secrets.mcpSecrets === undefined ? {} : { mcpSecrets: secrets.mcpSecrets }),
      },
      writeLine,
      browserPath === undefined ? port : withHeadlessShell(port, (answer) => makeHeadlessShell({ browserPath, serverPort, ownPorts, connectLocal: connectLocalPort, answer })),
    );
  }
}
