import { HEALTH_PATH } from "../health.js";
import { readSecret, SecretsError, TOKEN_FILE } from "../headless/secrets-dir.js";
import { CliError } from "./config.js";
import { CLI_PAIR_PATH, CLI_STATUS_PATH, type CliPairOffer, type CliStatus } from "./protocol.js";

/*
 * The CLI's client for the server on this machine: loopback only (`127.0.0.1`), the access token
 * from the secrets folder as a Bearer header. The token never goes in a URL, an argument or output.
 */

const LOOPBACK = "127.0.0.1";
const TIMEOUT_MS = 5_000;

export type Health = "ready" | "starting" | "down";

export const healthOf = async (fetchFn: typeof fetch, port: number): Promise<Health> => {
  try {
    const res = await fetchFn(`http://${LOOPBACK}:${port}${HEALTH_PATH}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    return res.status === 200 ? "ready" : "starting";
  } catch {
    return "down";
  }
};

/** The access token, from the secrets folder (refused when others can read it, like the server). */
export const readToken = (secretsDir: string): string => {
  let token: string | undefined;
  try {
    token = readSecret(secretsDir, TOKEN_FILE);
  } catch (error) {
    throw new CliError(error instanceof SecretsError ? error.message : "the access token could not be read");
  }
  if (token === undefined || token === "") throw new CliError("no access token yet: run `aftermath serve` (or `aftermath service install`) once");
  return token;
};

export class ServerDown extends CliError {}

const call = async <T>(fetchFn: typeof fetch, port: number, token: string, method: "GET" | "POST", path: string): Promise<T> => {
  let res: Response;
  try {
    res = await fetchFn(`http://${LOOPBACK}:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ServerDown(`the server is not running on 127.0.0.1:${port} (start it: aftermath service install, or aftermath serve)`);
  }
  if (res.status === 401) throw new CliError("the server refused the access token (is another server on this port?)");
  if (res.status === 404) throw new CliError("this server is too old for the CLI: run aftermath update");
  if (!res.ok) throw new CliError(`the server answered HTTP ${res.status}`);
  return (await res.json()) as T;
};

export const fetchStatus = (fetchFn: typeof fetch, port: number, token: string): Promise<CliStatus> => call(fetchFn, port, token, "GET", CLI_STATUS_PATH);

export const fetchPairOffer = (fetchFn: typeof fetch, port: number, token: string, fresh: boolean): Promise<CliPairOffer> =>
  call(fetchFn, port, token, fresh ? "POST" : "GET", CLI_PAIR_PATH);
