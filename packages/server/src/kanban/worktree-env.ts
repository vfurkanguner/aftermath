import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { Effect } from "effect";

/*
 * AFT-596: a project's environment, declared once, for every card.
 *
 * - Worktree files (`BOARD_WORKTREE_FILES_KEY_PREFIX`): the gitignored files and folders a card
 *   needs that git does not carry (`.env`, a generated icon catalog, a local config), one path per
 *   line, relative to the project root. Each new card worktree, and the merge tree before its
 *   checks, gets a copy of each from the project's checkout; a path already in the tree is never
 *   overwritten (the card's own edit stays), a path missing in the checkout is skipped, and so is
 *   a path git does not ignore in the tree (the harness's own commits would take it to main).
 * - Services (`BOARD_SERVICES_KEY_PREFIX`): what the tests need running, one per line:
 *   `Postgres 127.0.0.1:5437` (a name, then host:port), `127.0.0.1:6381`, or `Docker` (the Docker
 *   socket answers). Before a Test run or a merge check the board connects to each; one that does
 *   not answer holds the card as an environment problem ("Postgres at 127.0.0.1:5437 is not
 *   reachable"), never a test failure, and the card goes on once it answers.
 * - Board setup suggests both from main: gitignored files that exist there (no build output, no
 *   caches), and the ports of docker-compose services and of `.env` service URLs.
 */

// ------------------------------------------------------------------------------------- files

/** The declared paths, cleaned: one per line, `#` comments and blanks dropped, duplicates once. */
export const parseWorktreeFiles = (text: string): ReadonlyArray<string> => {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const path = line.replace(/\/+$/, "");
    if (path !== "" && !out.includes(path)) out.push(path);
  }
  return out;
};

/** Why a declared path is refused (absolute, or out of the tree), or null when it is fine. */
export const worktreeFileInvalid = (path: string): string | null => {
  if (isAbsolute(path) || /^[A-Za-z]:[\\/]/.test(path)) return `${path} is absolute: give a path inside the project`;
  const clean = normalize(path);
  if (clean === ".." || clean.startsWith(`..${sep}`) || clean === "." || clean === "") return `${path} is not inside the project`;
  if (clean === ".git" || clean.startsWith(`.git${sep}`)) return `${path} is inside .git`;
  return null;
};

export interface CopiedFiles {
  /** Copied into the tree now. */
  readonly copied: ReadonlyArray<string>;
  /** Already in the tree: left as they are. */
  readonly present: ReadonlyArray<string>;
  /** Not in the project's checkout either: nothing to copy. */
  readonly missing: ReadonlyArray<string>;
  /**
   * Not ignored by git in the tree: never copied. The harness commits a card worktree's changes
   * itself (`git add -A` before an update from main, before Done), so a copied file git does not
   * ignore (a `.env` the project's .gitignore misses) would land on the card's branch and on main.
   */
  readonly notIgnored: ReadonlyArray<string>;
}

const exists = (path: string) => lstat(path).then(() => true, () => false);

/**
 * Whether git ignores `path` in the repository at `tree` (`git check-ignore`, a folder asked with
 * its trailing slash so `Generated/` patterns match). Not a repository, or git failing: false.
 */
export const gitIgnores = (tree: string, path: string, folder: boolean): Promise<boolean> =>
  new Promise((resolve) => {
    execFile("git", ["-C", tree, "check-ignore", "-q", "--", folder ? `${path}/` : path], { timeout: 30_000 }, (error) =>
      resolve(error === null),
    );
  });

/**
 * Batched `git check-ignore -z --stdin` for multiple paths in one git spawn; returns the set of
 * query strings that git ignores. Folders are queried with a trailing `/` so `Generated/` matches.
 */
const gitIgnoredSet = (tree: string, queries: ReadonlyArray<string>): Promise<ReadonlySet<string>> =>
  queries.length === 0
    ? Promise.resolve(new Set())
    : new Promise((resolve) => {
        const child = spawn("git", ["-C", tree, "check-ignore", "-z", "--stdin"], {
          stdio: ["pipe", "pipe", "ignore"],
        });
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (out: ReadonlySet<string>) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(out);
        };
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(new Set());
        }, 30_000);
        child.stdout.on("data", (d: Buffer) => chunks.push(d));
        child.on("error", () => finish(new Set()));
        child.on("close", (code) => {
          if (code !== 0 && code !== 1) return finish(new Set());
          const raw = Buffer.concat(chunks).toString("utf8");
          const set = new Set<string>();
          for (const entry of raw.split("\0")) if (entry !== "") set.add(entry);
          finish(set);
        });
        child.stdin.on("error", () => undefined);
        child.stdin.end(`${queries.join("\0")}\0`);
      });

/** CoW clone (`cp -Rc` on macOS, `cp -a --reflink=auto` on Linux) for directories via atomic sibling temp path, falling back to `fs.cp`. */
const copyPathFast = async (from: string, to: string, isDir: boolean): Promise<void> => {
  if (isDir && (process.platform === "darwin" || process.platform === "linux")) {
    const tmp = `${to}.tmp-${randomUUID().slice(0, 8)}`;
    const args = process.platform === "darwin" ? ["-Rc", from, tmp] : ["-a", "--reflink=auto", from, tmp];
    const cloned = await new Promise<boolean>((resolve) => {
      execFile("/bin/cp", args, { timeout: 60_000 }, (err) => resolve(err === null));
    });
    if (cloned) {
      try {
        await rename(tmp, to);
        return;
      } catch {
        // Target may already exist or rename failed: clean up only our temp copy and fall back.
      }
    }
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
  await cp(from, to, { recursive: true, errorOnExist: false, force: false, verbatimSymlinks: true });
};

/**
 * Whether `dir`'s nearest existing folder resolves inside `root` (links followed): a missing
 * folder is judged by the first parent that exists, which the copy would write under.
 */
const insideTreeRoot = async (root: string, dir: string): Promise<boolean> => {
  let at = dir;
  for (;;) {
    const real = await realpath(at).catch(() => null);
    if (real !== null) return real === root || real.startsWith(`${root}${sep}`);
    const up = dirname(at);
    if (up === at) return false;
    at = up;
  }
};

/**
 * Copies each declared path from the checkout (`root`) into `tree` when the tree lacks it. Never
 * overwrites, never follows a path out of either tree, never fails: a path it cannot copy is
 * counted as missing.
 */
export const copyWorktreeFiles = (spec: {
  readonly root: string;
  readonly tree: string;
  readonly files: ReadonlyArray<string>;
}): Effect.Effect<CopiedFiles> =>
  Effect.promise(async () => {
    const copied: string[] = [];
    const present: string[] = [];
    const missing: string[] = [];
    const notIgnored: string[] = [];
    if (spec.root === "" || spec.tree === "" || normalize(spec.root) === normalize(spec.tree)) return { copied, present, missing, notIgnored };
    const realTreeRoot = await realpath(spec.tree).catch(() => null);

    interface Candidate {
      readonly path: string;
      readonly from: string;
      readonly to: string;
      readonly isDir: boolean;
      readonly query: string;
    }
    const candidates: Candidate[] = [];
    const uniqueFiles = [...new Set(spec.files)];
    const prelim = await Promise.all(
      uniqueFiles.map(async (path) => {
        if (worktreeFileInvalid(path) !== null) return { kind: "missing" as const, path };
        const from = join(spec.root, path);
        const to = join(spec.tree, path);
        const [toExists, source] = await Promise.all([exists(to), lstat(from).catch(() => null)]);
        if (toExists) return { kind: "present" as const, path };
        if (source === null) return { kind: "missing" as const, path };
        const isDir = source.isDirectory();
        return { kind: "check" as const, path, from, to, isDir, query: isDir ? `${path}/` : path };
      }),
    );
    for (const item of prelim) {
      if (item.kind === "missing") missing.push(item.path);
      else if (item.kind === "present") present.push(item.path);
      else candidates.push(item);
    }
    if (candidates.length === 0) return { copied, present, missing, notIgnored };

    const ignored = await gitIgnoredSet(
      spec.tree,
      candidates.map((c) => c.query),
    );
    const toCopy: Candidate[] = [];
    for (const c of candidates) {
      if (!ignored.has(c.query)) notIgnored.push(c.path);
      else toCopy.push(c);
    }

    // Separate entries whose ancestor directory is also being copied so concurrent `mkdir`/`cp`
    // can never race or nest directories; copy disjoint top-level entries in parallel first.
    const toCopyDirPaths = new Set(toCopy.filter((c) => c.isDir).map((c) => c.path));
    const hasAncestorInBatch = (p: string): boolean => {
      let cur = dirname(p);
      while (cur !== "." && cur !== "" && cur !== "/") {
        if (toCopyDirPaths.has(cur)) return true;
        const up = dirname(cur);
        if (up === cur) break;
        cur = up;
      }
      return false;
    };
    const independent = toCopy.filter((c) => !hasAncestorInBatch(c.path));
    const nested = toCopy.filter((c) => hasAncestorInBatch(c.path));

    const runCopy = async (c: Candidate): Promise<{ readonly path: string; readonly outcome: "copied" | "present" | "missing" }> => {
      if (realTreeRoot === null || !(await insideTreeRoot(realTreeRoot, dirname(c.to)))) {
        return { path: c.path, outcome: "missing" };
      }
      if (await exists(c.to)) return { path: c.path, outcome: "present" };
      const ok = await mkdir(dirname(c.to), { recursive: true })
        .then(() => insideTreeRoot(realTreeRoot, dirname(c.to)))
        .then((inside) => (inside ? Promise.resolve() : Promise.reject(new Error("outside"))))
        .then(() => copyPathFast(c.from, c.to, c.isDir))
        .then(
          () => true,
          () => false,
        );
      return { path: c.path, outcome: ok ? "copied" : "missing" };
    };

    const firstResults = await Promise.all(independent.map(runCopy));
    const nestedResults: Array<{ readonly path: string; readonly outcome: "copied" | "present" | "missing" }> = [];
    for (const c of nested) nestedResults.push(await runCopy(c));
    for (const r of [...firstResults, ...nestedResults]) {
      if (r.outcome === "copied") copied.push(r.path);
      else if (r.outcome === "present") present.push(r.path);
      else missing.push(r.path);
    }
    return { copied, present, missing, notIgnored };
  }).pipe(Effect.catchCause(() => Effect.succeed<CopiedFiles>({ copied: [], present: [], missing: [...spec.files], notIgnored: [] })));

// ------------------------------------------------------------------------------------- services

export type ServiceTarget =
  | { readonly kind: "tcp"; readonly host: string; readonly port: number }
  | { readonly kind: "docker" };

export interface Service {
  /** The owner's name for it ("Postgres"), or the address when none was given. */
  readonly name: string;
  readonly target: ServiceTarget;
}

const TCP = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/;

/** One line's service, or a reason it cannot be read. */
export const parseServiceLine = (line: string): Service | { readonly invalid: string } => {
  const words = line.trim().split(/\s+/);
  const last = words[words.length - 1] ?? "";
  if (words.length === 1 && last.toLowerCase() === "docker") return { name: "Docker", target: { kind: "docker" } };
  const m = TCP.exec(last);
  const port = m === null ? Number.NaN : Number(m[3]);
  if (m === null || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { invalid: `${line.trim()}: give a name and host:port (Postgres 127.0.0.1:5437), or Docker` };
  }
  const host = m[1] ?? m[2] ?? "";
  const name = words.slice(0, -1).join(" ");
  return { name: name === "" ? `${host}:${port}` : name, target: { kind: "tcp", host, port } };
};

/** The declared services (unreadable lines are left out: `servicesInvalid` names them). */
export const parseServices = (text: string): ReadonlyArray<Service> => {
  const out: Service[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const s = parseServiceLine(line);
    if (!("invalid" in s)) out.push(s);
  }
  return out;
};

/** The first unreadable service line's reason, or null. */
export const servicesInvalid = (text: string): string | null => {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const s = parseServiceLine(line);
    if ("invalid" in s) return s.invalid;
  }
  return null;
};

/** Why the owner's Worktree files or Services text is refused (the first problem), or null. */
export const worktreeEnvInvalid = (p: { readonly worktreeFiles?: string | undefined; readonly services?: string | undefined }): string | null => {
  for (const path of parseWorktreeFiles(p.worktreeFiles ?? "")) {
    const why = worktreeFileInvalid(path);
    if (why !== null) return why;
  }
  return servicesInvalid(p.services ?? "");
};

/** Where a service is, for the owner: `127.0.0.1:5437`, or Docker's socket. */
export const serviceAddress = (target: ServiceTarget): string =>
  target.kind === "docker" ? "its socket" : `${target.host.includes(":") ? `[${target.host}]` : target.host}:${target.port}`;

/** The hold's words for one service that did not answer. */
export const serviceDownCopy = (s: Service): string =>
  s.target.kind === "docker"
    ? "Docker is not running (no Docker socket answered)"
    : s.name === serviceAddress(s.target)
      ? `${s.name} is not reachable`
      : `${s.name} at ${serviceAddress(s.target)} is not reachable`;

/** The whole hold reason: every service down, then what to do. */
export const servicesDownReason = (down: ReadonlyArray<Service>): string =>
  `${down.map(serviceDownCopy).join("; ")}. Start ${down.length === 1 ? "it" : "them"} (the board's Services setting lists what the tests need); the card goes on once ${down.length === 1 ? "it answers" : "they answer"}`;

export const SERVICE_PROBE_TIMEOUT_MS = 1_500;
/** A Test run held for a service checks again this often. */
export const SERVICE_RECHECK_MS = 60_000;

/** The card's activity when declared worktree files were not copied because git does not ignore them. */
export const notIgnoredLine = (paths: ReadonlyArray<string>): string =>
  `Worktree files not copied: ${paths.join(", ")} ${paths.length === 1 ? "is" : "are"} not gitignored, so a commit would take ${paths.length === 1 ? "it" : "them"} to main. Ignore ${paths.length === 1 ? "it" : "them"} in .gitignore, or take ${paths.length === 1 ? "it" : "them"} out of the Worktree files setting`;

/** The card's activity when a hold starts (once per reason). */
export const servicesHeldLine = (reason: string): string => `Test run held (environment, not a test failure): ${reason}`;
/** The card's activity when a held run's services answer again. */
export const SERVICES_UP_LINE = "Services up again: the Test run goes on";

const probeSocket = (opts: { host: string; port: number } | { path: string }, timeoutMs: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = connect(opts as never);
    const done = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

/** Where Docker may answer: a unix socket, or a TCP host and port (`DOCKER_HOST=tcp://…`). */
export type DockerEndpoint = { readonly path: string } | { readonly host: string; readonly port: number };

/** A `DOCKER_HOST`-style URL as an endpoint; null for a scheme the probe cannot dial (ssh://, npipe://). */
export const dockerEndpointOf = (url: string): DockerEndpoint | null => {
  const value = url.trim();
  if (value.startsWith("unix://")) return value.length > "unix://".length ? { path: value.slice("unix://".length) } : null;
  if (value.startsWith("tcp://")) {
    try {
      const u = new URL(`http://${value.slice("tcp://".length)}`);
      const host = u.hostname.replace(/^\[(.*)\]$/, "$1");
      // Docker's own defaults: 2376 with TLS, 2375 without; the probe only opens the port.
      return host === "" ? null : { host, port: u.port === "" ? 2375 : Number(u.port) };
    } catch {
      return null;
    }
  }
  return null;
};

/**
 * The active docker context's endpoint (`docker context use`): `~/.docker/config.json`'s
 * `currentContext`, whose meta lives under `contexts/meta/<sha256 of its name>/meta.json`. Null
 * when the default context is in use or nothing can be read.
 */
export const dockerContextEndpoint = async (home: string = homedir()): Promise<DockerEndpoint | null> => {
  try {
    const config = JSON.parse(await readFile(join(home, ".docker/config.json"), "utf8")) as { currentContext?: unknown };
    const name = config.currentContext;
    if (typeof name !== "string" || name === "" || name === "default") return null;
    const id = createHash("sha256").update(name).digest("hex");
    const meta = JSON.parse(await readFile(join(home, ".docker/contexts/meta", id, "meta.json"), "utf8")) as {
      Endpoints?: { docker?: { Host?: unknown } };
    };
    const host = meta.Endpoints?.docker?.Host;
    return typeof host === "string" ? dockerEndpointOf(host) : null;
  } catch {
    return null;
  }
};

/**
 * Where Docker may answer, in order: `DOCKER_HOST` (unix:// or tcp://), then the sockets Docker
 * Desktop, OrbStack, Colima, Rancher Desktop and Linux use.
 */
export const dockerEndpoints = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): ReadonlyArray<DockerEndpoint> => {
  const fromEnv = env["DOCKER_HOST"] === undefined ? null : dockerEndpointOf(env["DOCKER_HOST"]);
  return [
    ...(fromEnv === null ? [] : [fromEnv]),
    { path: join(home, ".docker/run/docker.sock") },
    { path: join(home, ".orbstack/run/docker.sock") },
    { path: join(home, ".colima/default/docker.sock") },
    { path: join(home, ".rd/docker.sock") },
    { path: "/var/run/docker.sock" },
  ];
};

/** Whether one service answers now (Docker: probes all candidate endpoints concurrently, resolving true on the first hit). */
export const probeService = (target: ServiceTarget, timeoutMs = SERVICE_PROBE_TIMEOUT_MS): Promise<boolean> =>
  target.kind === "tcp"
    ? probeSocket({ host: target.host, port: target.port }, timeoutMs)
    : (async () => {
        const context = await dockerContextEndpoint();
        const endpoints = [...(context === null ? [] : [context]), ...dockerEndpoints()];
        if (endpoints.length === 0) return false;
        try {
          return await Promise.any(
            endpoints.map((endpoint) =>
              probeSocket(endpoint, timeoutMs).then((ok) => (ok ? true : Promise.reject(new Error("no")))),
            ),
          );
        } catch {
          return false;
        }
      })();

/**
 * The declared services that do not answer now (all probed at once). Empty: every one is up (or
 * none is declared). Never fails.
 */
export const servicesDown = (
  text: string,
  probe: (target: ServiceTarget) => Promise<boolean> = (t) => probeService(t),
): Effect.Effect<ReadonlyArray<Service>> =>
  Effect.promise(async () => {
    const services = parseServices(text);
    const up = await Promise.all(services.map((s) => probe(s.target).catch(() => false)));
    return services.filter((_, i) => up[i] !== true);
  }).pipe(Effect.catchCause(() => Effect.succeed<ReadonlyArray<Service>>([])));

// ------------------------------------------------------------------------------------- suggestions

/** Gitignored paths never suggested: dependencies, build output, caches, editor and OS litter. */
const NOT_SUGGESTED_DIR = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vite",
  "coverage",
  ".nyc_output",
  ".expo",
  "Pods",
  "DerivedData",
  ".build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".gradle",
  ".idea",
  ".vscode",
  ".aftermath",
  ".claude",
  ".worktrees",
  "tmp",
  ".tmp",
  "logs",
  "test-results",
  "playwright-report",
  ".wrangler",
  ".vercel",
  ".terraform",
]);
const NOT_SUGGESTED_FILE = [/\.log$/, /^\.DS_Store$/, /\.tsbuildinfo$/, /\.pid$/, /\.swp$/, /\.sqlite3?(?:-\w+)?$/, /\.db$/];
/**
 * A production env file (`.env.production`, `.env.prod.local`): it typically holds live
 * credentials, so it is never suggested for every card worktree; the owner may still add it.
 */
export const PRODUCTION_ENV = /^\.env\.(?:.+\.)?(?:prod|production)(?:\..+)?$/i;
/** Never offered for copying: an example is tracked anyway, and a key belongs to the owner alone. */
const SECRET_LIKE = [/\.pem$/, /\.p12$/, /\.key$/, /^id_[a-z0-9]+$/, PRODUCTION_ENV];
export const SUGGESTED_FILES_MAX = 20;

const suggestable = (path: string): boolean => {
  const parts = path.replace(/\/$/, "").split("/");
  if (parts.some((p) => NOT_SUGGESTED_DIR.has(p))) return false;
  const base = parts[parts.length - 1] ?? "";
  if (NOT_SUGGESTED_FILE.some((re) => re.test(base))) return false;
  if (SECRET_LIKE.some((re) => re.test(base))) return false;
  return true;
};

/** `git` in `cwd`: its NUL-separated records (`-z`), or null when it failed. */
const gitRecords = (cwd: string, args: ReadonlyArray<string>): Promise<ReadonlyArray<string> | null> =>
  new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout) =>
      resolve(error === null ? stdout.split("\0").filter((l) => l !== "") : null),
    );
  });

/**
 * The gitignored files and folders in the checkout a card worktree would lack, as the Worktree
 * files setting's text ("" none): `.env` files first, at most `SUGGESTED_FILES_MAX`. Each is the
 * path an ignore pattern matched (`git status --ignored=matching`), so an ignored folder is listed
 * whole and an untracked folder holding one (`apps/` with only `apps/ios/Generated/` in it) is not
 * listed in its place.
 */
export const suggestedWorktreeFiles = (root: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    if (root === "") return "";
    const records = await gitRecords(root, ["status", "--porcelain", "-z", "--ignored=matching", "--untracked-files=normal"]);
    if (records === null) return "";
    const lines = records.filter((r) => r.startsWith("!! ")).map((r) => r.slice(3));
    const paths = lines.map((l) => l.replace(/\/$/, "")).filter((p) => p !== "" && suggestable(p));
    const env = paths.filter((p) => /(^|\/)\.env(\.|$)/.test(p));
    const rest = paths.filter((p) => !env.includes(p));
    return [...env, ...rest].slice(0, SUGGESTED_FILES_MAX).join("\n");
  }).pipe(Effect.catchCause(() => Effect.succeed("")));

const SCHEME_NAMES: Readonly<Record<string, string>> = {
  postgres: "Postgres",
  postgresql: "Postgres",
  redis: "Redis",
  rediss: "Redis",
  mysql: "MySQL",
  mariadb: "MariaDB",
  mongodb: "MongoDB",
  amqp: "RabbitMQ",
  clickhouse: "ClickHouse",
  nats: "NATS",
};
const IMAGE_NAMES: ReadonlyArray<readonly [RegExp, string]> = [
  [/postgres|postgis|timescale/i, "Postgres"],
  [/redis|valkey|dragonfly/i, "Redis"],
  [/mysql/i, "MySQL"],
  [/mariadb/i, "MariaDB"],
  [/mongo/i, "MongoDB"],
  [/rabbitmq/i, "RabbitMQ"],
  [/clickhouse/i, "ClickHouse"],
  [/minio/i, "MinIO"],
  [/mailpit|mailhog/i, "Mail"],
  [/elasticsearch|opensearch/i, "Search"],
  [/kafka|redpanda/i, "Kafka"],
];
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "host.docker.internal"]);

const titleCase = (s: string) => (s === "" ? s : `${s[0]?.toUpperCase() ?? ""}${s.slice(1)}`);

/**
 * The host ports a docker-compose file publishes, per service (no YAML parser: the `ports:` list
 * items under each two-space-indented service). `"5437:5432"`, `127.0.0.1:6381:6379`,
 * `- 5432:5432/tcp`; a container-only port (`- 5432`) is not published to the host.
 */
export const composeServicePorts = (text: string): ReadonlyArray<{ readonly service: string; readonly image: string; readonly port: number }> => {
  const out: Array<{ service: string; image: string; port: number }> = [];
  let inServices = false;
  let service: string | null = null;
  let image = "";
  let inPorts = false;
  for (const raw of text.split("\n")) {
    const line = raw.replace(/#.*$/, "").replace(/\s+$/, "");
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inServices = /^services:\s*$/.test(line);
      service = null;
      inPorts = false;
      continue;
    }
    if (!inServices) continue;
    const head = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (head !== null && indent === 2) {
      service = head[1] ?? null;
      image = "";
      inPorts = false;
      continue;
    }
    if (service === null) continue;
    const key = /^\s+([A-Za-z_]+):\s*(.*)$/.exec(line);
    if (key !== null && !line.trimStart().startsWith("-")) {
      inPorts = key[1] === "ports";
      if (key[1] === "image") {
        image = (key[2] ?? "").replace(/["']/g, "");
        for (const o of out) if (o.service === service && o.image === "") o.image = image;
      }
      continue;
    }
    if (!inPorts) continue;
    const item = /^\s+-\s*["']?([^"'\s]+)["']?/.exec(line);
    if (item === null) continue;
    const parts = (item[1] ?? "").replace(/\/(?:tcp|udp)$/, "").split(":");
    if (parts.length < 2) continue;
    const port = Number((parts[parts.length - 2] ?? "").split("-")[0]);
    if (Number.isInteger(port) && port > 0 && port < 65536) out.push({ service, image, port });
  }
  return out;
};

/** The local service URLs of a `.env` file (`DATABASE_URL=postgres://…@localhost:5437/db`). */
export const envServiceUrls = (text: string): ReadonlyArray<{ readonly name: string; readonly host: string; readonly port: number }> => {
  const out: Array<{ name: string; host: string; port: number }> = [];
  for (const raw of text.split("\n")) {
    const m = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*["']?([a-z][a-z0-9+]*):\/\/(?:[^@\s/"']*@)?(\[[^\]]+\]|[^:/\s"']+):(\d{1,5})/.exec(raw);
    if (m === null) continue;
    const scheme = (m[1] ?? "").split("+")[0] ?? "";
    const name = SCHEME_NAMES[scheme];
    const host = (m[2] ?? "").replace(/^\[|\]$/g, "");
    const port = Number(m[3]);
    if (name === undefined || !LOCAL_HOSTS.has(host) || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    out.push({ name, host: host === "localhost" || host === "0.0.0.0" || host === "host.docker.internal" ? "127.0.0.1" : host, port });
  }
  return out;
};

const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "docker/docker-compose.yml", "docker/docker-compose.yaml"];

const envFilesIn = async (root: string): Promise<ReadonlyArray<string>> => {
  const names = await readdir(root).catch(() => [] as string[]);
  return names.filter((n) => /^\.env(\..+)?$/.test(n) && !/\.(example|sample|template|dist)$/.test(n)).map((n) => join(root, n));
};

/**
 * The services the project's files suggest, as the Services setting's text ("" none): each port
 * a docker-compose file publishes (named from its image or service), then each local service URL
 * of a `.env` file; one line per port.
 */
export const suggestedServices = (root: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    if (root === "") return "";
    const lines: string[] = [];
    const ports = new Set<number>();
    const add = (name: string, host: string, port: number) => {
      if (ports.has(port)) return;
      ports.add(port);
      lines.push(`${name} ${host}:${port}`);
    };
    for (const file of COMPOSE_FILES) {
      const text = await readFile(join(root, file), "utf8").catch(() => null);
      if (text === null) continue;
      for (const p of composeServicePorts(text)) {
        const named = IMAGE_NAMES.find(([re]) => re.test(p.image) || re.test(p.service));
        add(named?.[1] ?? titleCase(p.service), "127.0.0.1", p.port);
      }
    }
    for (const file of await envFilesIn(root)) {
      const text = await readFile(file, "utf8").catch(() => null);
      if (text === null) continue;
      for (const u of envServiceUrls(text)) add(u.name, u.host, u.port);
    }
    return lines.join("\n");
  }).pipe(Effect.catchCause(() => Effect.succeed("")));
