import { join } from "node:path";
import { type CliSettings, CliError, checkSettings, configPath, defaultSettings, type DirectSettings, IMAGE_CLI, loadSettings, saveSettings, SYSTEM_CONFIG_PATH, userConfigPath } from "./config.js";
import { doctorText, runDoctor, type Vacuum } from "./doctor.js";
import { pairOffer, pairText } from "./pair.js";
import { prepareServe, runServer } from "./serve.js";
import { managerFor, type NativeLaunch, type ServiceManager } from "./service.js";
import { type Ctx, gatherStatus, secretsDirOf, type StatusReport, statusText } from "./status.js";
import { realSystem, type System } from "./system.js";
import { DEFAULT_RELEASE_URL, installedVersion, updateDocker, updateNative } from "./update.js";

/*
 * `aftermath`: install, pair, check, update and repair Aftermath on your own server (a VPS, a Mac
 * mini, a Linux box). Managed cloud hosts don't need it. See infra/cloud-host/README.md.
 */

export const HELP = `aftermath: run Aftermath on your own server

Usage:
  aftermath serve [settings]                 run the server in the foreground
  aftermath service install [--docker] [--system [--user NAME]] [settings]
  aftermath service status|restart|uninstall [--json]
  aftermath pair [--new] [--json] [--no-qr]  the pair link, claim code and QR code
  aftermath status [--json]                  reach, paired account, agent sign-in, disk
  aftermath update [--channel NAME] [--yes]  a new CLI and server (or Docker image)
  aftermath doctor [--fix] [--json]          check git, bubblewrap, claude, secrets, database, disk
  aftermath version

Settings (saved by service install, read by serve):
  --data-dir PATH       data dir (default ~/.aftermath)
  --port N              loopback port (default 4780)
  --auth-url URL        the auth Worker
  --direct-port N       the public endpoint's port (all interfaces)
  --public HOST[:PORT]  the address clients dial (443 when no port)
  --tls-cert PATH --tls-key PATH   the endpoint terminates TLS itself (else put a TLS proxy in front)
  --trust-proxy         behind such a proxy (per-IP limits read X-Forwarded-For)
  --image NAME --container NAME --volume NAME   Docker mode (default aftermath-host, aftermath, aftermath-home)

No secret ever goes on the command line: the access token lives in <data dir>/secrets/token (0600).`;

const VALUE_FLAGS = new Set(["data-dir", "port", "auth-url", "direct-port", "public", "tls-cert", "tls-key", "image", "container", "volume", "channel", "user"]);
const BOOL_FLAGS = new Set(["docker", "system", "trust-proxy", "json", "new", "no-qr", "fix", "yes", "help"]);

export interface Parsed {
  readonly positional: ReadonlyArray<string>;
  readonly values: ReadonlyMap<string, string>;
  readonly bools: ReadonlySet<string>;
}

export const parseArgs = (argv: ReadonlyArray<string>): Parsed => {
  const positional: string[] = [];
  const values = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h") {
      bools.add("help");
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (name === "token") throw new CliError("the token is never given on the command line: it is read from <data dir>/secrets/token");
    if (BOOL_FLAGS.has(name)) {
      if (eq !== -1) throw new CliError(`--${name} takes no value`);
      bools.add(name);
    } else if (VALUE_FLAGS.has(name)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value === "") throw new CliError(`--${name} needs a value`);
      values.set(name, value);
    } else throw new CliError(`unknown option --${name} (aftermath --help)`);
  }
  return { positional, values, bools };
};

const portArg = (text: string, flag: string): number => {
  if (!/^\d{1,5}$/.test(text)) throw new CliError(`--${flag} must be a port number`);
  return Number(text);
};

/** The settings with the command line's over them. */
export const applyFlags = (base: CliSettings, p: Parsed): CliSettings => {
  const v = (k: string) => p.values.get(k);
  let direct: DirectSettings | undefined = base.direct;
  const touchesDirect = ["direct-port", "public", "tls-cert", "tls-key"].some((k) => p.values.has(k)) || p.bools.has("trust-proxy");
  if (touchesDirect) {
    const port = v("direct-port") ?? (direct === undefined ? undefined : String(direct.port));
    const pub = v("public") ?? direct?.public;
    if (port === undefined || pub === undefined) throw new CliError("the direct endpoint needs both --direct-port and --public");
    direct = {
      port: portArg(port, "direct-port"),
      public: pub,
      tlsCert: v("tls-cert") ?? direct?.tlsCert,
      tlsKey: v("tls-key") ?? direct?.tlsKey,
      trustProxy: p.bools.has("trust-proxy") || direct?.trustProxy === true,
    };
  }
  return checkSettings({
    ...base,
    ...(p.bools.has("docker") ? { mode: "docker" as const } : {}),
    ...(p.bools.has("system") ? { scope: "system" as const } : {}),
    ...(v("data-dir") === undefined ? {} : { dataDir: v("data-dir")! }),
    ...(v("port") === undefined ? {} : { port: portArg(v("port")!, "port") }),
    ...(v("auth-url") === undefined ? {} : { authUrl: v("auth-url")! }),
    ...(v("channel") === undefined ? {} : { channel: v("channel")! }),
    ...(v("image") === undefined ? {} : { image: v("image")! }),
    ...(v("container") === undefined ? {} : { container: v("container")! }),
    ...(v("volume") === undefined ? {} : { volume: v("volume")! }),
    direct,
  });
};

const SYSTEM_DATA_DIR = "/var/lib/aftermath";

export interface Deps {
  readonly sys: System;
  /** The CLI bundle this process runs (`dist/cli.js`). */
  readonly selfPath: string;
  readonly node: string;
  readonly arch: string;
  /** Injected by tests: the managers' fakes. */
  readonly manager?: (settings: CliSettings, launch: NativeLaunch, user: string | undefined) => ServiceManager;
  readonly vacuum?: Vacuum;
  /** Injected by tests: `serve` without starting a server. */
  readonly runServer?: typeof runServer;
  /** Injected by tests: the system unit's settings file (default /etc/aftermath/server.json). */
  readonly systemConfig?: string;
}

const launchOf = (d: Deps, env: NodeJS.ProcessEnv): NativeLaunch => {
  const root = env.AFTERMATH_INSTALL_ROOT;
  return { node: d.node, cli: root ? join(root, "current", "dist", "cli.js") : d.selfPath, configPath: configPath(env, d.sys.home, d.systemConfig ?? SYSTEM_CONFIG_PATH) };
};

const json = (sys: System, value: unknown) => sys.out(JSON.stringify(value, null, 2));

/** Runs the CLI; resolves the exit code. Errors are one line on stderr, never a stack or a secret. */
export const runCli = async (argv: ReadonlyArray<string>, d: Deps): Promise<number> => {
  const { sys } = d;
  try {
    const p = parseArgs(argv);
    const [command, sub] = p.positional;
    if (command === undefined || command === "help" || p.bools.has("help")) {
      sys.out(HELP);
      return 0;
    }
    const systemPath = d.systemConfig ?? SYSTEM_CONFIG_PATH;
    const loaded = loadSettings(sys.env, sys.home, systemPath);
    const settings = applyFlags(loaded.settings, p);
    const ctx: Ctx = { sys, settings, secretsDir: secretsDirOf(settings, sys.env) };
    const asJson = p.bools.has("json");
    const user = p.values.get("user") ?? sys.env.SUDO_USER ?? sys.env.USER;
    const manager = (s: CliSettings, env: NodeJS.ProcessEnv = sys.env) =>
      (d.manager ?? ((x, l, u) => managerFor(sys, x, l, u)))(s, launchOf(d, env), u(s));
    const u = (s: CliSettings) => (s.scope === "system" ? (s.serviceUser ?? user) : undefined);
    // A system unit's token is 0600 for its user: root is refused it like any other user (the
    // secrets folder's owner check), so these commands run as that user.
    const asServiceUser = (cmd: string): void => {
      if (sys.uid === 0 && settings.scope === "system" && settings.mode === "native" && settings.serviceUser !== undefined) {
        throw new CliError(`the server runs as ${settings.serviceUser}: sudo -u ${settings.serviceUser} aftermath ${cmd}`);
      }
    };
    // A Docker service: these commands run inside its container, against its loopback.
    const inContainer = (args: ReadonlyArray<string>): number => sys.runInteractive("docker", ["exec", settings.container, "node", IMAGE_CLI, ...args]);
    const delegate = settings.mode === "docker" && d.selfPath !== IMAGE_CLI;
    const containerStatus = (): StatusReport | undefined => {
      const r = sys.run("docker", ["exec", settings.container, "node", IMAGE_CLI, "status", "--json"]);
      try {
        return JSON.parse(r.stdout) as StatusReport;
      } catch {
        return undefined;
      }
    };

    switch (command) {
      case "version": {
        const root = sys.env.AFTERMATH_INSTALL_ROOT;
        sys.out(`aftermath ${(root === undefined ? undefined : installedVersion(root)) ?? sys.env.AFTERMATH_VERSION ?? "(development)"}`);
        return 0;
      }
      case "init": {
        const prepared = prepareServe(settings, sys.env);
        sys.out(prepared.madeToken ? "made the access token" : "the access token is in place");
        return 0;
      }
      case "serve": {
        if (settings.mode === "docker" && loaded.saved && p.bools.has("docker") === false && d.selfPath !== IMAGE_CLI) {
          throw new CliError("this server runs as a Docker service (aftermath service status); serve runs the native server only");
        }
        const prepared = prepareServe({ ...settings, mode: "native" }, sys.env);
        if (prepared.madeToken) sys.err(`[aftermath] made the access token in ${prepared.secretsDir} (0600)`);
        return await (d.runServer ?? runServer)(prepared);
      }
      case "service": {
        if (sub === "install") {
          // A user-scope (or Docker) install never starts from, nor writes, the system unit's file.
          const fromSystem = loaded.path === systemPath && !p.bools.has("system");
          let next = fromSystem ? applyFlags(defaultSettings(sys.env, sys.home), p) : settings;
          let saveEnv: NodeJS.ProcessEnv = { ...sys.env, AFTERMATH_CLI_CONFIG: userConfigPath(sys.env, sys.home) };
          if (next.scope === "system" && next.mode === "native") {
            if (sys.uid !== 0) throw new CliError("--system writes a system unit: run it with sudo");
            if (user === undefined || user === "root") throw new CliError("--system needs the user the server runs as: --user NAME (never root)");
            next = checkSettings({ ...next, serviceUser: user });
            if (!p.values.has("data-dir") && loaded.path !== systemPath) next = { ...next, dataDir: SYSTEM_DATA_DIR };
            const made = sys.run("install", ["-d", "-o", user, "-m", "700", next.dataDir]);
            if (made.status !== 0) throw new CliError(`could not make ${next.dataDir} for ${user}`);
            saveEnv = { ...sys.env, AFTERMATH_CLI_CONFIG: sys.env.AFTERMATH_CLI_CONFIG ?? systemPath };
          } else if (next.mode === "native") {
            // The first run's token and folders, made now so a broken setup fails here, not in the background.
            prepareServe(next, sys.env);
          }
          const path = saveSettings(saveEnv, next, sys.home, systemPath);
          const m = manager(next, saveEnv);
          m.install();
          sys.out(`installed the ${m.kind}; settings in ${path}`);
          sys.out(next.direct === undefined ? "next: aftermath status" : "next: aftermath pair (on a signed-in Mac: Machines → Add a machine → Own server)");
          return 0;
        }
        if (!loaded.saved) throw new CliError("no service installed (aftermath service install)");
        const m = manager(settings);
        if (sub === "restart") {
          m.restart();
          sys.out(`restarted the ${m.kind}`);
          return 0;
        }
        if (sub === "uninstall") {
          m.uninstall();
          sys.out(`removed the ${m.kind}${settings.mode === "docker" ? ` (the volume ${settings.volume} is kept)` : ` (the data in ${settings.dataDir} is kept)`}`);
          return 0;
        }
        if (sub === "status") {
          const state = m.state();
          const report = delegate ? (state.running ? containerStatus() : undefined) : await gatherStatus(ctx, state);
          const out = {
            service: state,
            health: report?.server.health ?? (state.running ? "unknown" : "down"),
            version: report?.server.version ?? null,
            port: settings.port,
            // Unknown when the server could not be asked (stopped, or its token is another user's).
            paired: report === undefined || report.server.version === null ? null : report.pairedAccount !== null,
          };
          if (asJson) json(sys, out);
          else {
            sys.out(`service   ${state.installed ? (state.running ? "running" : "stopped") : "not installed"} (${state.kind})`);
            if (report !== undefined) {
              sys.out(`health    ${out.health}`);
              sys.out(`version   ${out.version ?? "unknown"}`);
              sys.out(`port      ${out.port}`);
              sys.out(
                `paired    ${out.paired === null ? "unknown" : report.pairedAccount === null ? "no" : `yes, ${report.pairedAccount.name} <${report.pairedAccount.email}>`}`,
              );
            }
          }
          return state.running ? 0 : 3;
        }
        throw new CliError("service needs install, status, restart or uninstall");
      }
      case "status": {
        asServiceUser("status");
        if (delegate) return inContainer(asJson ? ["status", "--json"] : ["status"]);
        const state = loaded.saved && settings.mode === "native" ? safeState(() => manager(settings)) : null;
        const report: StatusReport = await gatherStatus(ctx, state);
        if (asJson) json(sys, report);
        else sys.out(statusText(report));
        return report.server.health === "down" ? 3 : 0;
      }
      case "pair": {
        asServiceUser("pair");
        if (delegate) return inContainer(["pair", ...(p.bools.has("new") ? ["--new"] : []), ...(asJson ? ["--json"] : []), ...(p.bools.has("no-qr") ? ["--no-qr"] : [])]);
        const offer = await pairOffer(ctx, p.bools.has("new"));
        if (asJson) json(sys, offer);
        else sys.out(pairText(offer, !p.bools.has("no-qr")));
        return 0;
      }
      case "doctor": {
        asServiceUser("doctor");
        if (delegate) return inContainer(["doctor", ...(p.bools.has("fix") ? ["--fix"] : []), ...(asJson ? ["--json"] : [])]);
        const checks = await runDoctor(ctx, p.bools.has("fix"), d.vacuum);
        if (asJson) json(sys, checks);
        else sys.out(doctorText(checks));
        return checks.some((c) => c.level === "fail") ? 1 : 0;
      }
      case "update": {
        const yes = p.bools.has("yes");
        if (settings.mode === "docker") {
          const r = await updateDocker(sys, settings, yes);
          if (loaded.saved) saveSettings(sys.env, r.settings, sys.home, systemPath);
          sys.out(r.text);
          return 0;
        }
        const service = loaded.saved ? manager(settings) : undefined;
        const text = await updateNative(sys, {
          yes,
          channel: settings.channel,
          installRoot: sys.env.AFTERMATH_INSTALL_ROOT,
          releaseUrl: sys.env.AFTERMATH_RELEASE_URL || DEFAULT_RELEASE_URL,
          arch: d.arch,
          service,
        });
        if (loaded.saved && p.values.has("channel")) saveSettings(sys.env, settings, sys.home, systemPath);
        sys.out(text);
        return 0;
      }
      default:
        throw new CliError(`unknown command ${command} (aftermath --help)`);
    }
  } catch (error) {
    if (error instanceof CliError) {
      sys.err(`aftermath: ${error.message}`);
      return 1;
    }
    sys.err(`aftermath: ${error instanceof Error ? error.message : "failed"}`);
    return 1;
  }
};

const safeState = (make: () => ServiceManager) => {
  try {
    return make().state();
  } catch {
    return null;
  }
};
