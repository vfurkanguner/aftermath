import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { HEADLESS_DEFAULT_PORT } from "../headless/launch.js";

/*
 * The `aftermath` CLI's settings for this machine's server, kept in one JSON file
 * (`$XDG_CONFIG_HOME/aftermath/server.json`, 0600 in a 0700 folder; `AFTERMATH_CLI_CONFIG`
 * overrides the path). It holds no secret: the access token stays in the secrets folder. `serve`
 * reads it under its own flags, `service install` writes it, so the background service runs
 * `aftermath serve` with nothing on its command line.
 */

export type ServiceMode = "native" | "docker";

export interface DirectSettings {
  readonly port: number;
  /** `host[:port]` clients dial. */
  readonly public: string;
  readonly tlsCert?: string | undefined;
  readonly tlsKey?: string | undefined;
  readonly trustProxy?: boolean | undefined;
}

export interface CliSettings {
  readonly mode: ServiceMode;
  readonly dataDir: string;
  readonly port: number;
  readonly authUrl?: string | undefined;
  readonly direct?: DirectSettings | undefined;
  /** systemd: a user unit (default) or a system one. */
  readonly scope: "user" | "system";
  /** A system unit's user (`--user`): the server runs as it, and its token is that user's alone. */
  readonly serviceUser?: string | undefined;
  readonly channel: string;
  /** Docker mode: the image (`infra/cloud-host`) and the container's name and volume. */
  readonly image: string;
  readonly container: string;
  readonly volume: string;
}

export const DEFAULT_CHANNEL = "stable";
export const DEFAULT_IMAGE = "aftermath-host";
export const DEFAULT_CONTAINER = "aftermath";
export const DEFAULT_VOLUME = "aftermath-home";
/** Inside the image (`infra/cloud-host/Dockerfile`). */
export const IMAGE_DATA_DIR = "/home/aftermath/.aftermath";
export const IMAGE_CLI = "/opt/aftermath/dist/cli.js";

export const defaultSettings = (env: NodeJS.ProcessEnv, home: string = homedir()): CliSettings => ({
  mode: "native",
  dataDir: env.AFTERMATH_DATA_DIR || join(home, ".aftermath"),
  // Inside the image the container's `-e AFTERMATH_PORT` is the port.
  port: /^\d{1,5}$/.test(env.AFTERMATH_PORT ?? "") ? Number(env.AFTERMATH_PORT) : HEADLESS_DEFAULT_PORT,
  scope: "user",
  channel: DEFAULT_CHANNEL,
  image: DEFAULT_IMAGE,
  container: DEFAULT_CONTAINER,
  volume: DEFAULT_VOLUME,
});

/** Where `service install --system` keeps the settings (0644: the service user reads them; no secret). */
export const SYSTEM_CONFIG_PATH = "/etc/aftermath/server.json";

/**
 * The settings file: `AFTERMATH_CLI_CONFIG`, else the user's own file, else (no user file) the system
 * unit's (`SYSTEM_CONFIG_PATH`), so every command after `service install --system` finds it.
 */
export const configPath = (env: NodeJS.ProcessEnv, home: string = homedir(), systemPath: string = SYSTEM_CONFIG_PATH): string => {
  if (env.AFTERMATH_CLI_CONFIG) return env.AFTERMATH_CLI_CONFIG;
  const user = userConfigPath(env, home);
  return !existsSync(user) && existsSync(systemPath) ? systemPath : user;
};

/** The user's own settings file (where a user-scope or Docker `service install` writes). */
export const userConfigPath = (env: NodeJS.ProcessEnv, home: string = homedir()): string =>
  env.AFTERMATH_CLI_CONFIG || join(env.XDG_CONFIG_HOME || join(home, ".config"), "aftermath", "server.json");

export class CliError extends Error {
  override readonly name = "CliError";
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The saved settings over the defaults; a missing file is the defaults. A broken one throws. */
export const loadSettings = (
  env: NodeJS.ProcessEnv,
  home: string = homedir(),
  systemPath: string = SYSTEM_CONFIG_PATH,
): { readonly settings: CliSettings; readonly saved: boolean; readonly path: string } => {
  const defaults = defaultSettings(env, home);
  const path = configPath(env, home, systemPath);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { settings: defaults, saved: false, path };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliError(`the settings file ${path} is not JSON`);
  }
  if (!isRecord(parsed)) throw new CliError(`the settings file ${path} is not a JSON object`);
  return { settings: checkSettings({ ...defaults, ...parsed } as CliSettings), saved: true, path };
};

const PORT_MAX = 65_535;
const validPort = (n: unknown): boolean => typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= PORT_MAX;

/** Refuses settings the server would refuse, naming the setting (never a secret: there is none). */
export const checkSettings = (s: CliSettings): CliSettings => {
  if (s.mode !== "native" && s.mode !== "docker") throw new CliError("mode must be native or docker");
  if (!isAbsolute(s.dataDir)) throw new CliError("the data dir must be an absolute path");
  if (!validPort(s.port)) throw new CliError("the port must be a port number (1-65535)");
  if (s.scope !== "user" && s.scope !== "system") throw new CliError("scope must be user or system");
  if (s.serviceUser !== undefined && !/^[a-z_][a-z0-9_.-]{0,31}$/.test(s.serviceUser)) throw new CliError("--user must be a user name");
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(s.channel)) throw new CliError("the channel must be a name like stable or beta");
  if (s.authUrl !== undefined && !/^https?:\/\//.test(s.authUrl)) throw new CliError("the auth URL must be an http(s) URL");
  for (const name of [s.image, s.container, s.volume]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,200}$/.test(name)) throw new CliError("the Docker image, container and volume names may hold letters, digits and _.:/@- only");
  }
  const d = s.direct;
  if (d !== undefined) {
    if (!validPort(d.port)) throw new CliError("the direct port must be a port number (1-65535)");
    if (typeof d.public !== "string" || !/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(d.public)) throw new CliError("--public must be host[:port]");
    if ((d.tlsCert === undefined) !== (d.tlsKey === undefined)) throw new CliError("--tls-cert and --tls-key go together");
    for (const p of [d.tlsCert, d.tlsKey]) if (p !== undefined && !isAbsolute(p)) throw new CliError("the TLS cert and key must be absolute paths");
  }
  return s;
};

/** Writes the settings atomically: 0600 in a 0700 folder; the system file 0644 (its service user reads it). */
export const saveSettings = (env: NodeJS.ProcessEnv, settings: CliSettings, home: string = homedir(), systemPath: string = SYSTEM_CONFIG_PATH): string => {
  const path = configPath(env, home, systemPath);
  const mode = path === systemPath ? 0o644 : 0o600;
  mkdirSync(dirname(path), { recursive: true, mode: path === systemPath ? 0o755 : 0o700 });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode });
  chmodSync(temp, mode);
  renameSync(temp, path);
  return path;
};

/** The environment the headless entry reads (`headless/launch.ts`, `machines/direct-config.ts`). */
export const serverEnvOf = (s: CliSettings, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...base };
  // Never handed on: the token is read from the secrets folder by the entry itself.
  delete env.AFTERMATH_TOKEN;
  // The endpoint comes from the settings; only its loopback bind (an SSH-tunnelled server, AFT-525) passes.
  for (const key of Object.keys(env)) if (key.startsWith("AFTERMATH_DIRECT_") && key !== "AFTERMATH_DIRECT_HOST") delete env[key];
  env.AFTERMATH_DATA_DIR = s.dataDir;
  env.AFTERMATH_PORT = String(s.port);
  env.NODE_ENV = "production";
  if (s.authUrl !== undefined) env.AFTERMATH_AUTH_URL = s.authUrl;
  if (s.direct !== undefined) {
    env.AFTERMATH_DIRECT_PORT = String(s.direct.port);
    env.AFTERMATH_DIRECT_PUBLIC = s.direct.public;
    if (s.direct.tlsCert !== undefined) env.AFTERMATH_DIRECT_TLS_CERT = s.direct.tlsCert;
    if (s.direct.tlsKey !== undefined) env.AFTERMATH_DIRECT_TLS_KEY = s.direct.tlsKey;
    if (s.direct.trustProxy === true) env.AFTERMATH_DIRECT_TRUST_PROXY = "1";
  }
  return env;
};

/** The same settings for the container (`-e NAME=value`; none of them is a secret). */
export const dockerEnvOf = (s: CliSettings): ReadonlyArray<readonly [string, string]> => {
  const out: Array<readonly [string, string]> = [["AFTERMATH_PORT", String(s.port)]];
  if (s.authUrl !== undefined) out.push(["AFTERMATH_AUTH_URL", s.authUrl]);
  if (s.direct !== undefined) {
    out.push(["AFTERMATH_DIRECT_PORT", String(s.direct.port)], ["AFTERMATH_DIRECT_PUBLIC", s.direct.public]);
    if (s.direct.tlsCert !== undefined) out.push(["AFTERMATH_DIRECT_TLS_CERT", s.direct.tlsCert]);
    if (s.direct.tlsKey !== undefined) out.push(["AFTERMATH_DIRECT_TLS_KEY", s.direct.tlsKey]);
    if (s.direct.trustProxy === true) out.push(["AFTERMATH_DIRECT_TRUST_PROXY", "1"]);
  }
  return out;
};
