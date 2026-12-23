import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type CliSettings, CliError, dockerEnvOf, IMAGE_CLI } from "./config.js";
import type { System } from "./system.js";

/*
 * `aftermath service …`: the server as a background service. A systemd unit on Linux (user unit by
 * default, `--system` for a system one), a launchd agent on macOS, or a Docker container
 * (`--docker`, the `infra/cloud-host` image). A native service runs `aftermath serve` with no
 * arguments: its settings are in the CLI's settings file, its token in the secrets folder.
 */

export const SERVICE_NAME = "aftermath";
export const LAUNCHD_LABEL = "ai.aftermath.server";

export interface ServiceState {
  readonly installed: boolean;
  readonly running: boolean;
  /** How it is run: "systemd user unit", "launchd agent", "docker container aftermath". */
  readonly kind: string;
}

export interface ServiceManager {
  readonly kind: string;
  readonly install: () => void;
  readonly state: () => ServiceState;
  readonly restart: () => void;
  readonly uninstall: () => void;
}

export interface NativeLaunch {
  /** Absolute: the Node binary. */
  readonly node: string;
  /** Absolute: the CLI bundle a service runs (`<install root>/current/dist/cli.js`, stable across updates). */
  readonly cli: string;
  /** The settings file, handed to the service as `AFTERMATH_CLI_CONFIG` (none: the arguments say it all). */
  readonly configPath?: string;
}

/**
 * AFT-647: what an SSH host's server unit adds (its own name, the `serve` arguments of the
 * `~/.aftermath` layout, loopback env, restarted always, its log). Defaults: `aftermath service`'s.
 */
export interface UnitOptions {
  readonly description?: string;
  /** After the CLI: default `serve`. */
  readonly args?: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
  readonly restart?: "always" | "on-failure";
  /** systemd: where stdout and stderr go (`append:<file>`). */
  readonly output?: string;
  /** launchd: the agent's label (default `ai.aftermath.server`). */
  readonly label?: string;
}

const envOf = (launch: NativeLaunch, opts: UnitOptions): [string, string][] => [
  ...(launch.configPath === undefined ? [] : ([["AFTERMATH_CLI_CONFIG", launch.configPath]] as [string, string][])),
  ...Object.entries(opts.env ?? {}),
];

const must = (sys: System, file: string, args: ReadonlyArray<string>, what: string): void => {
  const r = sys.run(file, args);
  if (r.status !== 0) throw new CliError(`${what} failed: ${(r.stderr || r.stdout).trim().split("\n").slice(-3).join(" ") || `exit ${r.status}`}`);
};

const systemdQuote = (s: string): string => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

export const systemdUnit = (launch: NativeLaunch, scope: "user" | "system", user: string | undefined, opts: UnitOptions = {}): string =>
  [
    "[Unit]",
    `Description=${opts.description ?? "Aftermath server"}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `ExecStart=${[systemdQuote(launch.node), systemdQuote(launch.cli), ...(opts.args ?? ["serve"]).map((a) => (/^[\w.:/=-]+$/.test(a) ? a : systemdQuote(a)))].join(" ")}`,
    ...envOf(launch, opts).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`),
    ...(scope === "system" && user !== undefined ? [`User=${user}`] : []),
    "UMask=0077",
    ...(opts.output === undefined ? [] : [`StandardOutput=${opts.output}`, `StandardError=${opts.output}`]),
    `Restart=${opts.restart ?? "on-failure"}`,
    "RestartSec=5",
    "",
    "[Install]",
    `WantedBy=${scope === "system" ? "multi-user.target" : "default.target"}`,
    "",
  ].join("\n");

export const systemdUnitPath = (scope: "user" | "system", home: string, env: NodeJS.ProcessEnv): string =>
  scope === "system"
    ? `/etc/systemd/system/${SERVICE_NAME}.service`
    : join(env.XDG_CONFIG_HOME || join(home, ".config"), "systemd", "user", `${SERVICE_NAME}.service`);

export const systemdManager = (sys: System, settings: CliSettings, launch: NativeLaunch, user: string | undefined): ServiceManager => {
  const scope = settings.scope;
  const ctl = (...args: string[]) => (scope === "user" ? ["--user", ...args] : args);
  const path = systemdUnitPath(scope, sys.home, sys.env);
  const kind = `systemd ${scope} unit`;
  return {
    kind,
    install: () => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, systemdUnit(launch, scope, user), { mode: 0o644 });
      must(sys, "systemctl", ctl("daemon-reload"), "systemctl daemon-reload");
      must(sys, "systemctl", ctl("enable", "--now", SERVICE_NAME), "systemctl enable --now");
      // A user unit stops at logout unless lingering is on; ask once, never fail on it.
      if (scope === "user" && sys.env.USER !== undefined) sys.run("loginctl", ["enable-linger", sys.env.USER]);
    },
    state: () => {
      const installed = existsSync(path);
      const r = sys.run("systemctl", ctl("is-active", SERVICE_NAME));
      return { installed, running: r.stdout.trim() === "active", kind };
    },
    restart: () => must(sys, "systemctl", ctl("restart", SERVICE_NAME), "systemctl restart"),
    uninstall: () => {
      sys.run("systemctl", ctl("disable", "--now", SERVICE_NAME));
      rmSync(path, { force: true });
      sys.run("systemctl", ctl("daemon-reload"));
    },
  };
};

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export const launchdPlist = (launch: NativeLaunch, logFile: string, opts: UnitOptions = {}): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    `  <key>Label</key><string>${xml(opts.label ?? LAUNCHD_LABEL)}</string>`,
    "  <key>ProgramArguments</key>",
    `  <array>${[launch.node, launch.cli, ...(opts.args ?? ["serve"])].map((a) => `<string>${xml(a)}</string>`).join("")}</array>`,
    "  <key>EnvironmentVariables</key>",
    `  <dict>${envOf(launch, opts)
      .map(([k, v]) => `<key>${xml(k)}</key><string>${xml(v)}</string>`)
      .join("")}</dict>`,
    "  <key>RunAtLoad</key><true/>",
    opts.restart === "always" ? "  <key>KeepAlive</key><true/>" : "  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "  <key>Umask</key><integer>63</integer>",
    `  <key>StandardOutPath</key><string>${xml(logFile)}</string>`,
    `  <key>StandardErrorPath</key><string>${xml(logFile)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");

export const launchdManager = (sys: System, settings: CliSettings, launch: NativeLaunch): ServiceManager => {
  const path = join(sys.home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  // The login session's domain when someone is logged in at the console; a headless Mac reached only
  // over SSH has no gui domain, so the agent goes into the user's background domain there.
  const uid = sys.uid ?? 0;
  const domains = [`gui/${uid}`, `user/${uid}`] as const;
  const targetIn = (domain: string) => `${domain}/${LAUNCHD_LABEL}`;
  /** Where the agent is loaded now (the gui domain when it is in neither). */
  const loaded = (): { target: string; print: { status: number | null; stdout: string } } => {
    for (const d of domains) {
      const r = sys.run("launchctl", ["print", targetIn(d)]);
      if (r.status === 0) return { target: targetIn(d), print: r };
    }
    return { target: targetIn(domains[0]), print: { status: 1, stdout: "" } };
  };
  const kind = "launchd agent";
  return {
    kind,
    install: () => {
      const logDir = join(settings.dataDir, "logs");
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, launchdPlist(launch, join(logDir, "server.log")), { mode: 0o644 });
      for (const d of domains) sys.run("launchctl", ["bootout", targetIn(d)]);
      const gui = sys.run("launchctl", ["bootstrap", domains[0], path]);
      if (gui.status === 0) return;
      must(sys, "launchctl", ["bootstrap", domains[1], path], "launchctl bootstrap");
    },
    state: () => {
      const r = loaded().print;
      return { installed: existsSync(path), running: r.status === 0 && /\bstate = running\b/.test(r.stdout), kind };
    },
    restart: () => must(sys, "launchctl", ["kickstart", "-k", loaded().target], "launchctl kickstart"),
    uninstall: () => {
      for (const d of domains) sys.run("launchctl", ["bootout", targetIn(d)]);
      rmSync(path, { force: true });
    },
  };
};

/** `docker run` for the server container (no secret among its arguments). */
export const dockerRunArgs = (s: CliSettings): string[] => [
  "run",
  "-d",
  "--name",
  s.container,
  "--restart",
  "unless-stopped",
  // bubblewrap needs user namespaces and its own /proc (infra/cloud-host/README.md, "Sandbox").
  "--security-opt",
  "seccomp=unconfined",
  "--security-opt",
  "apparmor=unconfined",
  "--security-opt",
  "systempaths=unconfined",
  "-v",
  `${s.volume}:/home/aftermath`,
  ...(s.direct === undefined ? [] : ["-p", `${s.direct.port}:${s.direct.port}`]),
  ...dockerEnvOf(s).flatMap(([k, v]) => ["-e", `${k}=${v}`]),
  s.image,
];

export const dockerManager = (sys: System, settings: CliSettings): ServiceManager => {
  const kind = `docker container ${settings.container}`;
  const start = () => {
    sys.run("docker", ["rm", "-f", settings.container]);
    must(sys, "docker", dockerRunArgs(settings), "docker run");
  };
  return {
    kind,
    install: () => {
      must(sys, "docker", ["volume", "create", settings.volume], "docker volume create");
      // The data dir and the token are made inside the volume, by the image's own CLI: the token
      // never crosses a command line or `docker inspect`.
      must(sys, "docker", ["run", "--rm", "-v", `${settings.volume}:/home/aftermath`, "--entrypoint", "node", settings.image, IMAGE_CLI, "init"], "making the token");
      start();
    },
    state: () => {
      const r = sys.run("docker", ["inspect", "-f", "{{.State.Status}}", settings.container]);
      return { installed: r.status === 0, running: r.stdout.trim() === "running", kind };
    },
    restart: () => must(sys, "docker", ["restart", settings.container], "docker restart"),
    uninstall: () => {
      sys.run("docker", ["rm", "-f", settings.container]);
    },
  };
};

/** Recreates the container on the current image (after `docker pull`). */
export const dockerRecreate = (sys: System, settings: CliSettings): void => {
  sys.run("docker", ["rm", "-f", settings.container]);
  must(sys, "docker", dockerRunArgs(settings), "docker run");
};

export const managerFor = (sys: System, settings: CliSettings, launch: NativeLaunch, user: string | undefined): ServiceManager => {
  if (settings.mode === "docker") return dockerManager(sys, settings);
  if (sys.platform === "linux") return systemdManager(sys, settings, launch, user);
  if (sys.platform === "darwin") {
    if (settings.scope === "system") throw new CliError("--system is for Linux (systemd); on macOS the service is a launchd agent of your user");
    return launchdManager(sys, settings, launch);
  }
  throw new CliError(`no service manager for ${sys.platform}: use --docker, or run aftermath serve under your own supervisor`);
};
