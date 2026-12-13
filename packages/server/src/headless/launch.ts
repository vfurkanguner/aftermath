import { isAbsolute, join } from "node:path";
import { HEADLESS_SECRETS_DIR } from "../config.js";

/*
 * Cloud 1: the headless server's launch settings, from its environment (no Electron, no
 * `parentPort`). Every value is checked here; a wrong one refuses the boot with a message that
 * names the variable, never its value.
 *
 *   AFTERMATH_DATA_DIR      required, absolute: the data volume's folder
 *   AFTERMATH_SECRETS_DIR   optional, absolute: default `<data dir>/secrets`
 *   AFTERMATH_PORT          optional: the loopback port (default `HEADLESS_DEFAULT_PORT`)
 *   AFTERMATH_TOKEN         optional: the access token (else `<secrets>/token`); removed from the
 *                           environment at once, so nothing the server starts inherits it
 *   AFTERMATH_AUTH_URL      optional: the auth Worker (read by `readConfig`)
 *   AFTERMATH_CONTROL_TOKEN optional: a managed cloud host's control token (Cloud 3); removed from
 *                           the environment at once (`cloud-host/control-token.ts`)
 */

export const HEADLESS_DEFAULT_PORT = 4780;
const PORT_MAX = 65_535;

export interface HeadlessLaunch {
  readonly dataDir: string;
  readonly secretsDir: string;
  readonly port: number;
}

export type HeadlessLaunchResult = { readonly ok: true; readonly launch: HeadlessLaunch } | { readonly ok: false; readonly message: string };

const refuse = (message: string): HeadlessLaunchResult => ({ ok: false, message });

export const headlessLaunchOf = (env: NodeJS.ProcessEnv): HeadlessLaunchResult => {
  const dataDir = env.AFTERMATH_DATA_DIR ?? "";
  if (dataDir === "") return refuse("no-data-dir: set AFTERMATH_DATA_DIR to the data volume's folder");
  if (!isAbsolute(dataDir)) return refuse("data-dir-relative: AFTERMATH_DATA_DIR must be an absolute path");
  const secretsDir = env.AFTERMATH_SECRETS_DIR || join(dataDir, HEADLESS_SECRETS_DIR);
  if (!isAbsolute(secretsDir)) return refuse("secrets-dir-relative: AFTERMATH_SECRETS_DIR must be an absolute path");
  const rawPort = env.AFTERMATH_PORT ?? "";
  const port = rawPort === "" ? HEADLESS_DEFAULT_PORT : Number(rawPort);
  if (!/^\d*$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > PORT_MAX) {
    return refuse("port-invalid: AFTERMATH_PORT must be a port number (1-65535)");
  }
  return { ok: true, launch: { dataDir, secretsDir, port } };
};
