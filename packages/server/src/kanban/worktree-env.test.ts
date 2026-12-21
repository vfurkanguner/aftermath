import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import {
  composeServicePorts,
  copyWorktreeFiles,
  dockerContextEndpoint,
  dockerEndpointOf,
  dockerEndpoints,
  envServiceUrls,
  parseServiceLine,
  parseServices,
  parseWorktreeFiles,
  servicesDown,
  servicesDownReason,
  suggestedServices,
  suggestedWorktreeFiles,
  worktreeEnvInvalid,
} from "./worktree-env.js";

// AFT-596 (review): these drive real git. Run from the repo root (no server config) the default 5s
// timeout applied and a slow git failed tests at random; the server config's 30s, whatever runs them.
vi.setConfig({ testTimeout: 30_000 });

/** AFT-596: the gitignored files a card needs and the services its tests need. */

let dir = "";
let n = 0;
const fresh = () => {
  n += 1;
  const d = join(dir, `t${n}`);
  mkdirSync(d, { recursive: true });
  return d;
};
const run = <A>(e: Effect.Effect<A>) => Effect.runPromise(e);
/** A git repository ignoring these patterns (in `.git/info/exclude`, as a card worktree shares it). */
const repoIgnoring = (patterns: ReadonlyArray<string>) => {
  const d = fresh();
  execFileSync("git", ["init", "-q"], { cwd: d, stdio: "pipe" });
  writeFileSync(join(d, ".git", "info", "exclude"), `${patterns.join("\n")}\n`);
  return d;
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "worktree-env-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("worktree files", () => {
  test("parses one path per line, comments and duplicates dropped", () => {
    expect(parseWorktreeFiles("# local\n.env\n\napps/ios/Icons/\n.env\n")).toEqual([".env", "apps/ios/Icons"]);
  });

  test("refuses absolute paths and paths out of the project", () => {
    expect(worktreeEnvInvalid({ worktreeFiles: "/etc/passwd" })).toContain("absolute");
    expect(worktreeEnvInvalid({ worktreeFiles: "../other/.env" })).toContain("not inside");
    expect(worktreeEnvInvalid({ worktreeFiles: ".git/config" })).toContain(".git");
    expect(worktreeEnvInvalid({ worktreeFiles: ".env\napps/web/.env.local" })).toBeNull();
  });

  test("copies missing files and folders from the checkout, never overwriting the tree's own", async () => {
    const root = fresh();
    const tree = repoIgnoring([".env", "apps/ios/Icons.xcassets/", "local.json"]);
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://localhost:5437/db\n");
    mkdirSync(join(root, "apps/ios/Icons.xcassets/a.imageset"), { recursive: true });
    writeFileSync(join(root, "apps/ios/Icons.xcassets/a.imageset/Contents.json"), "{}");
    writeFileSync(join(root, "local.json"), "main's");
    writeFileSync(join(tree, "local.json"), "the card's");
    const out = await run(
      copyWorktreeFiles({ root, tree, files: [".env", "apps/ios/Icons.xcassets", "local.json", "absent.txt"] }),
    );
    expect(out.copied).toEqual([".env", "apps/ios/Icons.xcassets"]);
    expect(out.present).toEqual(["local.json"]);
    expect(out.missing).toEqual(["absent.txt"]);
    expect(readFileSync(join(tree, ".env"), "utf8")).toContain("5437");
    expect(existsSync(join(tree, "apps/ios/Icons.xcassets/a.imageset/Contents.json"))).toBe(true);
    expect(readFileSync(join(tree, "local.json"), "utf8")).toBe("the card's");
    // Again: everything is there now, nothing copied.
    const again = await run(copyWorktreeFiles({ root, tree, files: [".env"] }));
    expect(again.copied).toEqual([]);
  });

  test("never writes through a folder the tree made a link out of the tree", async () => {
    const root = fresh();
    const tree = repoIgnoring(["local.json", "config/"]);
    const outside = fresh();
    mkdirSync(join(root, "config"));
    writeFileSync(join(root, "config/local.json"), "{}");
    symlinkSync(outside, join(tree, "config"));
    const out = await run(copyWorktreeFiles({ root, tree, files: ["config/local.json"] }));
    expect(out.copied).toEqual([]);
    expect(existsSync(join(outside, "local.json"))).toBe(false);
  });

  // AFT-596 (review): the harness commits a card worktree itself (`git add -A`), so a declared file
  // git does not ignore there would reach the card's branch and main: it is never copied.
  test("a declared path git does not ignore in the tree is never copied", async () => {
    const root = fresh();
    const tree = repoIgnoring([".env"]);
    writeFileSync(join(root, ".env"), "A=1\n");
    mkdirSync(join(root, "apps/api"), { recursive: true });
    writeFileSync(join(root, "apps/api/.env"), "DATABASE_URL=postgres://u:secret@localhost:5437/x\n");
    writeFileSync(join(root, "local.json"), "{}");
    const out = await run(copyWorktreeFiles({ root, tree, files: [".env", "apps/api/.env", "local.json"] }));
    // `.env` (root only, as in the .gitignore) is ignored at the root but also under apps/api:
    // gitignore patterns without a slash match at any depth.
    expect(out.copied).toEqual([".env", "apps/api/.env"]);
    expect(out.notIgnored).toEqual(["local.json"]);
    expect(existsSync(join(tree, "local.json"))).toBe(false);
    // Anchored to the root (`/.env`): the nested one is not ignored, so not copied.
    const anchored = repoIgnoring(["/.env"]);
    const second = await run(copyWorktreeFiles({ root, tree: anchored, files: [".env", "apps/api/.env"] }));
    expect(second.copied).toEqual([".env"]);
    expect(second.notIgnored).toEqual(["apps/api/.env"]);
    expect(existsSync(join(anchored, "apps/api/.env"))).toBe(false);
    // Not a git repository: nothing can be known ignored, nothing is copied.
    const plain = fresh();
    expect((await run(copyWorktreeFiles({ root, tree: plain, files: [".env"] }))).notIgnored).toEqual([".env"]);
  });
});

describe("services", () => {
  let server: Server;
  let port = 0;
  beforeAll(
    () =>
      new Promise<void>((resolve) => {
        server = createServer((s) => s.end()).listen(0, "127.0.0.1", () => {
          const a = server.address();
          port = typeof a === "object" && a !== null ? a.port : 0;
          resolve();
        });
      }),
  );
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  test("parses name host:port, a bare address, and Docker", () => {
    expect(parseServiceLine("Postgres 127.0.0.1:5437")).toEqual({ name: "Postgres", target: { kind: "tcp", host: "127.0.0.1", port: 5437 } });
    expect(parseServiceLine("localhost:6381")).toEqual({ name: "localhost:6381", target: { kind: "tcp", host: "localhost", port: 6381 } });
    expect(parseServiceLine("docker")).toEqual({ name: "Docker", target: { kind: "docker" } });
    expect("invalid" in parseServiceLine("Postgres")).toBe(true);
    expect(worktreeEnvInvalid({ services: "Redis 127.0.0.1:99999" })).toContain("host:port");
    expect(parseServices("# needed\nPostgres 127.0.0.1:5437\nRedis 127.0.0.1:6381")).toHaveLength(2);
  });

  test("a service that answers is up; one that does not is named with its address", async () => {
    // A port nothing listens on: the server's, once closed.
    const closed = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const a = s.address();
        const p = typeof a === "object" && a !== null ? a.port : 0;
        s.close(() => resolve(p));
      });
    });
    const down = await run(servicesDown(`Api 127.0.0.1:${port}\nPostgres 127.0.0.1:${closed}`));
    expect(down.map((s) => s.name)).toEqual(["Postgres"]);
    expect(servicesDownReason(down)).toMatch(new RegExp(`^Postgres at 127\\.0\\.0\\.1:${closed} is not reachable\\. Start it`));
    expect(await run(servicesDown(""))).toEqual([]);
  });

  test("the probe is a seam: every declared service is asked", async () => {
    const asked: string[] = [];
    const down = await run(
      servicesDown("Postgres 127.0.0.1:5437\nRedis 127.0.0.1:6381\nDocker", async (t) => {
        asked.push(t.kind === "tcp" ? String(t.port) : "docker");
        return t.kind === "tcp" && t.port === 6381;
      }),
    );
    expect(asked).toEqual(["5437", "6381", "docker"]);
    expect(servicesDownReason(down)).toBe(
      "Postgres at 127.0.0.1:5437 is not reachable; Docker is not running (no Docker socket answered). Start them (the board's Services setting lists what the tests need); the card goes on once they answer",
    );
  });
});

describe("suggestions (a project like Rovenue)", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Owner", "-c", "user.email=owner@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd,
      stdio: "pipe",
    });

  test("compose ports and .env URLs", () => {
    const compose = [
      "version: '3'",
      "services:",
      "  db:",
      "    image: postgres:16",
      "    ports:",
      '      - "5437:5432"',
      "  cache:",
      "    image: redis:7",
      "    ports:",
      "      - 127.0.0.1:6381:6379/tcp",
      "  worker:",
      "    ports:",
      "      - 9000",
      "volumes:",
      "  data:",
    ].join("\n");
    expect(composeServicePorts(compose)).toEqual([
      { service: "db", image: "postgres:16", port: 5437 },
      { service: "cache", image: "redis:7", port: 6381 },
    ]);
    expect(envServiceUrls("DATABASE_URL=postgresql://u:p@localhost:5437/app\nREDIS_URL=redis://127.0.0.1:6381\nAPI=https://example.com:443\n")).toEqual([
      { name: "Postgres", host: "127.0.0.1", port: 5437 },
      { name: "Redis", host: "127.0.0.1", port: 6381 },
    ]);
  });

  test("suggests the gitignored files main has (no build output) and the services it names", async () => {
    const root = fresh();
    git(root, "init", "-q");
    writeFileSync(join(root, ".gitignore"), ".env\n.env.*\nnode_modules/\ndist/\napps/ios/Generated/\n*.log\n");
    writeFileSync(join(root, "docker-compose.yml"), "services:\n  postgres:\n    image: postgres:16\n    ports:\n      - '5437:5432'\n");
    mkdirSync(join(root, "apps/ios"), { recursive: true });
    writeFileSync(join(root, "apps/ios/App.swift"), "");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    writeFileSync(join(root, ".env"), "DATABASE_URL=postgres://localhost:5437/x\nREDIS_URL=redis://localhost:6381/0\n");
    mkdirSync(join(root, "node_modules/x"), { recursive: true });
    writeFileSync(join(root, "node_modules/x/index.js"), "");
    mkdirSync(join(root, "dist"));
    writeFileSync(join(root, "dist/out.js"), "");
    mkdirSync(join(root, "apps/ios/Generated"), { recursive: true });
    writeFileSync(join(root, "apps/ios/Generated/Icons.swift"), "");
    writeFileSync(join(root, "debug.log"), "");
    // AFT-615: production env files hold live credentials: never suggested for every worktree.
    writeFileSync(join(root, ".env.production"), "STRIPE_KEY=sk_live_x\n");
    writeFileSync(join(root, ".env.prod.local"), "STRIPE_KEY=sk_live_x\n");
    writeFileSync(join(root, ".env.test"), "A=1\n");
    expect(await run(suggestedWorktreeFiles(root))).toBe(".env\n.env.test\napps/ios/Generated");
    expect(await run(suggestedServices(root))).toBe("Postgres 127.0.0.1:5437\nRedis 127.0.0.1:6381");
    expect(await run(suggestedServices(""))).toBe("");
  });

  // The e2e's case: `apps/` tracks nothing and holds only the ignored `apps/ios/Generated/`, ignored
  // through `.git/info/exclude`. The ignored folder is suggested, never the whole `apps/` around it.
  test("an untracked folder holding only an ignored one: the ignored folder is suggested, not its parent", async () => {
    const root = fresh();
    git(root, "init", "-q");
    writeFileSync(join(root, "README.md"), "x\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "init");
    writeFileSync(join(root, ".git", "info", "exclude"), ".env\napps/ios/Generated/\nnode_modules/\n");
    writeFileSync(join(root, ".env"), "A=1\n");
    mkdirSync(join(root, "apps/ios/Generated"), { recursive: true });
    writeFileSync(join(root, "apps/ios/Generated/Icons.swift"), "");
    mkdirSync(join(root, "node_modules/x"), { recursive: true });
    writeFileSync(join(root, "node_modules/x/index.js"), "");
    writeFileSync(join(root, "notes with space.txt"), "untracked, not ignored\n");
    expect(await run(suggestedWorktreeFiles(root))).toBe(".env\napps/ios/Generated");
  });
});

describe("AFT-615: where Docker answers", () => {
  test("DOCKER_HOST unix:// and tcp:// are both probed; ssh:// is not dialled", () => {
    expect(dockerEndpointOf("unix:///run/user/501/docker.sock")).toEqual({ path: "/run/user/501/docker.sock" });
    expect(dockerEndpointOf("tcp://192.168.64.2:2376")).toEqual({ host: "192.168.64.2", port: 2376 });
    expect(dockerEndpointOf("tcp://docker.local")).toEqual({ host: "docker.local", port: 2375 });
    expect(dockerEndpointOf("ssh://me@box")).toBeNull();
    const home = "/Users/me";
    const list = dockerEndpoints({ DOCKER_HOST: "tcp://127.0.0.1:2375" }, home);
    expect(list[0]).toEqual({ host: "127.0.0.1", port: 2375 });
    expect(list).toContainEqual({ path: "/Users/me/.rd/docker.sock" });
  });

  test("the active docker context's endpoint is read from ~/.docker", async () => {
    const home = fresh();
    mkdirSync(join(home, ".docker"), { recursive: true });
    expect(await dockerContextEndpoint(home)).toBeNull();
    writeFileSync(join(home, ".docker/config.json"), JSON.stringify({ currentContext: "rancher-desktop" }));
    const { createHash } = await import("node:crypto");
    const id = createHash("sha256").update("rancher-desktop").digest("hex");
    mkdirSync(join(home, ".docker/contexts/meta", id), { recursive: true });
    writeFileSync(
      join(home, ".docker/contexts/meta", id, "meta.json"),
      JSON.stringify({ Name: "rancher-desktop", Endpoints: { docker: { Host: "unix:///Users/me/.rd/docker.sock" } } }),
    );
    expect(await dockerContextEndpoint(home)).toEqual({ path: "/Users/me/.rd/docker.sock" });
    writeFileSync(join(home, ".docker/config.json"), JSON.stringify({ currentContext: "default" }));
    expect(await dockerContextEndpoint(home)).toBeNull();
  });
});
