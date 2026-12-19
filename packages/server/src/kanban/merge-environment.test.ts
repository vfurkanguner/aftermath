import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectProfile } from "@aftermath/contracts";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  copyDeclaredFiles,
  defaultProbe,
  environmentFailureLine,
  environmentSkips,
  mainRedCause,
  missingRequirements,
  parseMergeEnvironment,
} from "./merge-environment.js";
import {
  AFFECTED_UNIT_TESTS,
  affectedFormOf,
  type ResolvedCheck,
  resolveChecks,
  runnableChecks,
  type UnitTestSource,
} from "./merge-queue.js";

/*
 * AFT-594 (bug): on a pnpm/turbo monorepo (broworks) the default merge check `pnpm exec turbo run
 * test` ran the whole monorepo, which main itself could not pass: every card was held "main is red".
 * Even affected tests pulled in a DB-backed backend that has no `.env` and no Postgres in the merge
 * tree (71 files failing), and the card was held for hours. Now the whole-suite forms run the
 * affected packages, and a package the merge tree cannot run is skipped for the environment.
 */

const turboPnpm: ProjectProfile = {
  packageManager: "pnpm",
  taskRunner: "turbo",
  workspaces: true,
  scripts: [],
  workspaceScripts: ["test", "typecheck"],
};

const packages: Record<string, unknown> = {
  "packages/backend/package.json": { name: "@broverse/backend", scripts: { test: "vitest run" } },
  "apps/hemen-kpss-backend/package.json": { name: "hemen-kpss-backend", scripts: { test: "jest" } },
  "apps/posely-web/package.json": { name: "posely-web", scripts: { test: "vitest run" } },
};
const exists = (rel: string) => rel in packages;
const source = (profile: ProjectProfile): UnitTestSource => ({
  profile,
  readPackage: (rel) => packages[rel] ?? null,
});
const commands = (checks: ReadonlyArray<ResolvedCheck>) =>
  runnableChecks(checks).map((c) => c.command);

describe("AFT-594: a monorepo's whole-suite merge check runs the affected packages", () => {
  test("broworks: `pnpm exec turbo run test` runs the touched packages' tests; the infra-bound backend is skipped for the environment", async () => {
    const env = parseMergeEnvironment(
      JSON.stringify({
        packages: {
          "apps/hemen-kpss-backend": {
            requires: ["env:apps/hemen-kpss-backend/.env", "tcp:5437", "tcp:6381"],
          },
        },
        copy: ["apps/hemen-kpss-backend/.env"],
      }),
    );
    const skips = await environmentSkips(env, {
      fileExists: () => false,
      listening: async () => false,
    });
    const paths = ["packages/backend/src/rovenue.ts", "apps/hemen-kpss-backend/src/stub.ts"];
    const checks = resolveChecks(
      ["pnpm exec turbo run test"],
      paths,
      exists,
      null,
      source(turboPnpm),
      skips,
    );
    expect(commands(checks)).toEqual(["pnpm exec turbo run test --filter=@broverse/backend"]);
    expect(checks.flatMap((c) => c.skip ?? [])).toEqual([
      "Merge check skipped: unit tests: apps/hemen-kpss-backend (affected only; configured: pnpm exec turbo run test) (environment: apps/hemen-kpss-backend/.env missing, nothing listening on 127.0.0.1:5437, nothing listening on 127.0.0.1:6381)",
    ]);
  });

  test("its requirements met: the backend's tests run", async () => {
    const env = parseMergeEnvironment(
      JSON.stringify({
        packages: {
          "apps/hemen-kpss-backend": { requires: ["env:apps/hemen-kpss-backend/.env", "tcp:5437"] },
        },
      }),
    );
    const skips = await environmentSkips(env, {
      fileExists: () => true,
      listening: async () => true,
    });
    const checks = resolveChecks(
      ["pnpm exec turbo run test"],
      ["apps/hemen-kpss-backend/src/a.ts"],
      exists,
      null,
      source(turboPnpm),
      skips,
    );
    expect(commands(checks)).toEqual(["pnpm exec turbo run test --filter=hemen-kpss-backend"]);
  });

  test("a declared opt-out: never run in the merge tree, the reason is the note", async () => {
    const env = parseMergeEnvironment(
      JSON.stringify({ packages: { "apps/posely-web": { skip: "needs a browser" } } }),
    );
    const skips = await environmentSkips(env, {
      fileExists: () => true,
      listening: async () => true,
    });
    const checks = resolveChecks(
      [AFFECTED_UNIT_TESTS],
      ["apps/posely-web/x.ts"],
      exists,
      null,
      source(turboPnpm),
      skips,
    );
    expect(commands(checks)).toEqual([]);
    expect(checks[0]?.skip).toBe(
      "Merge check skipped: unit tests: apps/posely-web (environment: needs a browser)",
    );
  });

  test("the monorepo whole-suite forms map to affected-unit-tests; a root `npm test` only at a workspace root", () => {
    for (const c of [
      "turbo run test",
      "turbo test",
      "pnpm exec turbo run test",
      "npx turbo run test",
      "npm exec --no -- turbo run test",
      "yarn turbo run test",
      "pnpm exec nx run-many -t test",
      "pnpm -r test",
      "pnpm -r run test",
      "pnpm -r --if-present run test",
      "pnpm --recursive test",
      "npm test --workspaces",
      "npm run test --workspaces --if-present",
      "yarn workspaces foreach -A run test",
      "bun run --filter '*' test",
    ]) {
      expect(affectedFormOf(c), c).toBe(AFFECTED_UNIT_TESTS);
    }
    for (const c of ["npm test", "pnpm test", "npm run test", "yarn test", "bun run test"]) {
      expect(affectedFormOf(c), c).toBeNull();
      expect(affectedFormOf(c, true), c).toBe(AFFECTED_UNIT_TESTS);
    }
    for (const c of ["turbo run test --filter=web", "pnpm -r build", "npx jest", "bun test"])
      expect(affectedFormOf(c, true), c).toBeNull();
  });

  test("a workspace root's `npm test` runs the touched packages (a known non-Vite+ workspace profile)", () => {
    const npmWs: ProjectProfile = {
      packageManager: "npm",
      taskRunner: "none",
      workspaces: true,
      scripts: ["test"],
      workspaceScripts: ["test"],
    };
    const checks = resolveChecks(
      ["npm test"],
      ["apps/posely-web/a.ts"],
      exists,
      null,
      source(npmWs),
    );
    expect(commands(checks)).toEqual(["npm run test -w apps/posely-web"]);
    // Not a workspace: the root script is the owner's, as written.
    const single: ProjectProfile = { ...npmWs, workspaces: false };
    expect(
      commands(resolveChecks(["npm test"], ["apps/posely-web/a.ts"], exists, null, source(single))),
    ).toEqual(["npm test"]);
  });

  test("a change outside the packages still runs the whole suite as configured (never no check)", () => {
    const checks = resolveChecks(
      ["pnpm exec turbo run test"],
      ["turbo.json", "packages/backend/a.ts"],
      exists,
      null,
      source(turboPnpm),
    );
    expect(commands(checks)).toEqual(["pnpm exec turbo run test"]);
  });

  /*
   * Review: a change outside the packages (a lockfile bump) ran the whole suite as configured, the
   * infra-bound backend included, though aftermath.merge.json declared it: the card was held "main is
   * red" again. The whole suite now leaves the skipped packages out, each with a note.
   */
  test("review: a lockfile change runs the whole suite without the declared infra-bound package, which is noted", () => {
    const skips = new Map([["apps/hemen-kpss-backend", "apps/hemen-kpss-backend/.env missing"]]);
    const paths = ["pnpm-lock.yaml", "packages/backend/src/rovenue.ts"];
    const whole = (configured: string, profile: ProjectProfile, workspace: ReadonlyArray<string> | null = null) =>
      resolveChecks([configured], paths, exists, null, source(profile), skips, workspace);
    const note = (configured: string) =>
      `Merge check skipped: unit tests: apps/hemen-kpss-backend (whole suite; configured: ${configured}) (environment: apps/hemen-kpss-backend/.env missing)`;

    const turbo = whole("pnpm exec turbo run test", turboPnpm);
    expect(commands(turbo)).toEqual(["pnpm exec turbo run test --filter='!hemen-kpss-backend'"]);
    expect(turbo.flatMap((c) => c.skip ?? [])).toEqual([note("pnpm exec turbo run test")]);

    const pnpmWs: ProjectProfile = { ...turboPnpm, taskRunner: "none" };
    const pnpm = whole("pnpm -r --if-present run test", pnpmWs);
    expect(commands(pnpm)).toEqual(["pnpm --filter '!./apps/hemen-kpss-backend' -r --if-present run test"]);
    expect(pnpm.flatMap((c) => c.skip ?? [])).toEqual([note("pnpm -r --if-present run test")]);

    expect(commands(whole("pnpm exec nx run-many -t test", { ...turboPnpm, taskRunner: "nx" }))).toEqual([
      "pnpm exec nx run-many -t test --exclude=hemen-kpss-backend",
    ]);
    expect(commands(whole("yarn workspaces foreach -A run test", { ...turboPnpm, packageManager: "yarn", taskRunner: "none" }))).toEqual([
      "yarn workspaces foreach -A --exclude hemen-kpss-backend run test",
    ]);

    // No filter of its own: every other workspace package's own tests.
    const npmWs: ProjectProfile = { packageManager: "npm", taskRunner: "none", workspaces: true, scripts: ["test"], workspaceScripts: ["test"] };
    const all = ["apps/hemen-kpss-backend", "apps/posely-web", "packages/backend"];
    const npm = whole("npm test", npmWs, all);
    expect(commands(npm)).toEqual(["npm run test -w apps/posely-web", "npm run test -w packages/backend"]);
    expect(npm.flatMap((c) => c.skip ?? [])).toEqual([note("npm test")]);
    // The workspace's packages unknown: as configured (never no check).
    expect(commands(whole("npm test", npmWs))).toEqual(["npm test"]);
  });
});

describe("AFT-594: aftermath.merge.json", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), "aft594-"));
    dirs.push(d);
    return d;
  };

  test("parsed: paths that leave the root and malformed requirements are dropped; unreadable is nothing", () => {
    const env = parseMergeEnvironment(
      JSON.stringify({
        packages: {
          "apps/api/": {
            requires: ["env:apps/api/.env", "tcp:localhost:6379", "postgres", "env:../secret"],
          },
          "../outside": { skip: "x" },
          "apps/none": {},
          "apps/off": { skip: true },
        },
        copy: ["apps/api/.env", "/etc/passwd", "../x", "apps/api/.env"],
      }),
    );
    expect([...env.packages]).toEqual([
      ["apps/api", { skip: null, requires: ["env:apps/api/.env", "tcp:localhost:6379"] }],
      ["apps/off", { skip: "declared skipped", requires: [] }],
    ]);
    expect(env.copy).toEqual(["apps/api/.env"]);
    expect(parseMergeEnvironment("{nope").packages.size).toBe(0);
    expect(parseMergeEnvironment(null).copy).toEqual([]);
  });

  test("declared gitignored files are copied from the checkout into the merge tree; absent ones are left out", async () => {
    const from = tmp();
    const to = tmp();
    mkdirSync(join(from, "apps/api"), { recursive: true });
    writeFileSync(join(from, "apps/api/.env"), "DATABASE_URL=x\n");
    expect(await copyDeclaredFiles(from, to, ["apps/api/.env", "apps/web/.env"])).toEqual([
      "apps/api/.env",
    ]);
    expect(readFileSync(join(to, "apps/api/.env"), "utf8")).toBe("DATABASE_URL=x\n");
    expect(existsSync(join(to, "apps/web/.env"))).toBe(false);
  });

  test("review: a symlink the card committed at the declared path (file or folder) is never followed; the outside file stays untouched", async () => {
    const from = tmp();
    const outside = tmp();
    mkdirSync(join(from, "apps/api"), { recursive: true });
    mkdirSync(join(from, "apps/web"), { recursive: true });
    writeFileSync(join(from, "apps/api/.env"), "SECRET=1\n");
    writeFileSync(join(from, "apps/web/.env"), "SECRET=2\n");
    writeFileSync(join(outside, "victim"), "original\n");
    const to = tmp();
    // The target file itself is a symlink out of the tree.
    mkdirSync(join(to, "apps/api"), { recursive: true });
    symlinkSync(join(outside, "victim"), join(to, "apps/api/.env"));
    // A folder on the way is a symlink out of the tree.
    symlinkSync(outside, join(to, "apps/web"));
    expect(await copyDeclaredFiles(from, to, ["apps/api/.env", "apps/web/.env"])).toEqual([]);
    expect(readFileSync(join(outside, "victim"), "utf8")).toBe("original\n");
    expect(existsSync(join(outside, ".env"))).toBe(false);
    expect(lstatSync(join(to, "apps/api/.env")).isSymbolicLink()).toBe(true);
    // A regular file already there is replaced, and no temporary file is left behind.
    const plain = tmp();
    mkdirSync(join(plain, "apps/api"), { recursive: true });
    writeFileSync(join(plain, "apps/api/.env"), "old\n");
    expect(await copyDeclaredFiles(from, plain, ["apps/api/.env"])).toEqual(["apps/api/.env"]);
    expect(readFileSync(join(plain, "apps/api/.env"), "utf8")).toBe("SECRET=1\n");
    expect(readdirSync(join(plain, "apps/api"))).toEqual([".env"]);
  });

  test("requirements are probed for real: a file in the tree, something listening on a port", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const port = (server.address() as { port: number }).port;
      const tree = tmp();
      writeFileSync(join(tree, ".env"), "");
      const probe = defaultProbe((rel) => existsSync(join(tree, rel)));
      expect(await missingRequirements(["env:.env", `tcp:127.0.0.1:${port}`], probe)).toEqual([]);
      server.close();
      await new Promise((r) => setTimeout(r, 20));
      expect(await missingRequirements(["env:apps/x/.env", `tcp:${port}`], probe)).toEqual([
        "apps/x/.env missing",
        `nothing listening on 127.0.0.1:${port}`,
      ]);
    } finally {
      server.close();
    }
  });
});

describe("AFT-594: a red main's hold says environment or code", () => {
  test("environment lines", () => {
    for (const line of [
      "Error: connect ECONNREFUSED 127.0.0.1:5437",
      "PrismaClientInitializationError: Can't reach database server at `localhost:5440`",
      "Error: ENOENT: no such file or directory, open '/x/apps/api/.env'",
      "Invalid environment variables: DATABASE_URL Required",
      "Missing required environment variable DATABASE_URL",
    ]) {
      expect(environmentFailureLine(`some output\n${line}\n 71 failed`), line).toBe(line);
    }
    expect(
      environmentFailureLine("FAIL src/a.test.ts\nAssertionError: expected 1 to be 2\n 1 failed"),
    ).toBeNull();
  });

  test("the why", () => {
    expect(mainRedCause("unit tests: apps/api", "AssertionError")).toBe(
      "unit tests: apps/api fails on main too: main's code is red",
    );
    expect(mainRedCause("unit tests: apps/api", null)).toBe(
      "unit tests: apps/api fails on main too: main's code is red",
    );
    expect(mainRedCause("unit tests: apps/api", "connect ECONNREFUSED 127.0.0.1:6381")).toBe(
      "unit tests: apps/api fails on main too: the merge tree's environment, not code (connect ECONNREFUSED 127.0.0.1:6381); declare the package's requirements in aftermath.merge.json",
    );
  });
});
