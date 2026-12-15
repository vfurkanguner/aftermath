import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { directConfigOf } from "../machines/direct-config.js";
import { headlessLaunchOf } from "../headless/launch.js";
import { ensureSecretsDir, readSecret, SecretsError, TOKEN_FILE, TOKEN_MIN_LENGTH, writeSecret } from "../headless/secrets-dir.js";
import { type CliSettings, CliError, serverEnvOf } from "./config.js";

/*
 * `aftermath serve`: the headless server (`dist/headless.js`) in the foreground, with the same env
 * the Docker entry gets. The first run makes the data dir (0700), the secrets folder (0700) and a
 * random access token (0600); it refuses what the entry refuses (a relative data dir, a bad port,
 * a secrets folder or token others can read, a broken direct endpoint setting) before starting.
 */

const TOKEN_BYTES = 32;

export interface Prepared {
  readonly env: NodeJS.ProcessEnv;
  readonly dataDir: string;
  readonly secretsDir: string;
  readonly port: number;
  readonly madeToken: boolean;
}

/** Checks the settings as the entry would and makes what a first run needs. Throws CliError. */
export const prepareServe = (settings: CliSettings, baseEnv: NodeJS.ProcessEnv): Prepared => {
  const env = serverEnvOf(settings, baseEnv);
  const launch = headlessLaunchOf(env);
  if (!launch.ok) throw new CliError(launch.message);
  const direct = directConfigOf(env);
  if (direct.problem !== undefined) throw new CliError(direct.problem);
  const { dataDir, secretsDir, port } = launch.launch;
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    chmodSync(dataDir, 0o700);
  }
  let madeToken = false;
  try {
    ensureSecretsDir(secretsDir);
    const token = readSecret(secretsDir, TOKEN_FILE);
    if (token === undefined || token === "") {
      writeSecret(secretsDir, TOKEN_FILE, randomBytes(TOKEN_BYTES).toString("hex"));
      madeToken = true;
    } else if (token.length < TOKEN_MIN_LENGTH) {
      throw new CliError(`token-short: the access token must be at least ${TOKEN_MIN_LENGTH} characters`);
    }
  } catch (error) {
    if (error instanceof SecretsError) throw new CliError(error.message);
    throw error;
  }
  return { env, dataDir, secretsDir, port, madeToken };
};

/** `dist/headless.js`, beside this bundle (`dist/cli.js`). */
export const headlessEntry = (): string => join(dirname(fileURLToPath(import.meta.url)), "headless.js");

/** Runs the server until it exits; SIGINT/SIGTERM are handed to it. Resolves its exit code. */
export const runServer = (prepared: Prepared, entry: string = headlessEntry()): Promise<number> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [entry], { env: prepared.env, stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => () => void child.kill(signal);
    const onInt = forward("SIGINT");
    const onTerm = forward("SIGTERM");
    process.on("SIGINT", onInt);
    process.on("SIGTERM", onTerm);
    child.on("exit", (code, signal) => {
      process.off("SIGINT", onInt);
      process.off("SIGTERM", onTerm);
      resolve(code ?? (signal === null ? 1 : 0));
    });
    child.on("error", () => resolve(1));
  });
