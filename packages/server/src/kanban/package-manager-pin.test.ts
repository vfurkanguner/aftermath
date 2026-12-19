import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { CheckOutcome } from "./merge-checks.js";
import { CONFIG_CHANGED_REASON, INSTALL_COMMAND, prepareDependencies } from "./merge-deps.js";
import {
  corepackEnv,
  ensurePinnedManager,
  type ManagerProbe,
  managerCommand,
  mismatchReason,
  parsePinnedManager,
  pinnedEnv,
  resolveManager,
  resolveProjectManager,
  SANDBOX_COREPACK_DIR,
  sandboxedPinnedEnv,
  setCorepackHome,
  shimPath,
} from "./package-manager-pin.js";
import { pinnedManagerView } from "./project-profile-store.js";
import { PIN_CHANGED_REASON, pinnedPnpmInstall } from "./worktree-modules.js";

/** AFT-576: the board installs with the project's own package manager (its pin, through corepack). */

let dir = "";
let n = 0;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-pm-pin-")));
  setCorepackHome(join(dir, "data"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const write = (path: string, content: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

const corepackAt = (path: string): ManagerProbe => ({ corepack: async () => path, version: async () => null });
const noCorepack = (onPath: string | null): ManagerProbe => ({ corepack: async () => null, version: async () => onPath });

describe("parsePinnedManager", () => {
  test("packageManager: the name and exact version, a hash suffix dropped", () => {
    expect(parsePinnedManager({ packageManager: "pnpm@10.18.2" })).toEqual({ name: "pnpm", version: "10.18.2", source: "packageManager" });
    expect(parsePinnedManager({ packageManager: "yarn@4.5.0+sha512.abc" })).toEqual({ name: "yarn", version: "4.5.0", source: "packageManager" });
  });

  test("devEngines.packageManager when there is no packageManager field", () => {
    expect(parsePinnedManager({ devEngines: { packageManager: { name: "pnpm", version: "10.18.2" } } })).toEqual({
      name: "pnpm",
      version: "10.18.2",
      source: "devEngines",
    });
  });

  test("no field, a range, bun or garbage: no pin (today's behaviour)", () => {
    expect(parsePinnedManager({ name: "x" })).toBeNull();
    expect(parsePinnedManager({ devEngines: { packageManager: { name: "pnpm", version: "^10" } } })).toBeNull();
    expect(parsePinnedManager({ packageManager: "bun@1.2.0" })).toBeNull();
    expect(parsePinnedManager({ packageManager: "pnpm" })).toBeNull();
    expect(parsePinnedManager(null)).toBeNull();
  });
});

describe("resolveManager", () => {
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;

  test("corepack when there is one; else the PATH's only when it is exactly the pin; else unavailable", async () => {
    expect(await resolveManager(null, corepackAt("/x/corepack"))).toEqual({ kind: "unpinned" });
    expect(await resolveManager(pin, corepackAt("/x/corepack"))).toEqual({ kind: "corepack", pin, corepack: "/x/corepack" });
    expect(await resolveManager(pin, noCorepack("10.18.2"))).toEqual({ kind: "on-path", pin });
    expect(await resolveManager(pin, noCorepack("9.15.0"))).toEqual({ kind: "unavailable", pin, found: "9.15.0" });
  });

  test("a mismatch is named as such, and nothing runs", async () => {
    const reason = await ensurePinnedManager({ kind: "unavailable", pin, found: "11.2.0" });
    expect(reason).toBe(mismatchReason(pin, "11.2.0"));
    expect(reason).toContain("the project wants pnpm@10.18.2, the board has pnpm 11.2.0");
  });

  test("the command runs the pinned version through corepack, with its cache under the data dir", () => {
    expect(managerCommand({ kind: "corepack", pin, corepack: "/a b/corepack" }, "pnpm", "install")).toBe("'/a b/corepack' pnpm@10.18.2 install");
    expect(managerCommand({ kind: "unpinned" }, "pnpm", "install")).toBe("pnpm install");
    expect(corepackEnv()).toMatchObject({ COREPACK_HOME: join(dir, "data", "corepack"), COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" });
    expect(corepackEnv({ offline: true })).toMatchObject({ COREPACK_ENABLE_NETWORK: "0" });
  });

  test("the owner's setup command gets a PATH shim that runs the pin", async () => {
    const env = await shimPath({ kind: "corepack", pin, corepack: "/x/corepack" }, "/usr/bin");
    const shimDir = join(dir, "data", "corepack", "shims", "pnpm@10.18.2");
    expect(env).toEqual({ PATH: `${shimDir}:/usr/bin` });
    expect(readFileSync(join(shimDir, "pnpm"), "utf8")).toBe('#!/bin/sh\nexec /x/corepack pnpm@10.18.2 "$@"\n');
    expect(statSync(join(shimDir, "pnpm")).mode & 0o111).toBe(0o111);
    expect(await shimPath({ kind: "unpinned" }, "/usr/bin")).toEqual({});
  });
});

describe("AFT-598: no corepack dead end; the message names the project and card", () => {
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;

  test("pnpm 10 or later on PATH runs a packageManager pin itself, without corepack", async () => {
    // broworks: pnpm@10.18.2 pinned, pnpm 12.6.0 on the board, no corepack.
    const res = await resolveManager(pin, noCorepack("12.6.0"));
    expect(res).toEqual({ kind: "self-switch", pin, found: "12.6.0" });
    expect(managerCommand(res, "pnpm", "install")).toBe("pnpm install");
    expect(pinnedEnv(res)).toEqual({ npm_config_manage_package_manager_versions: "true" });
    // A devEngines pin is not one pnpm switches to; a pnpm older than 10 does not switch.
    expect((await resolveManager({ ...pin, source: "devEngines" }, noCorepack("12.6.0"))).kind).toBe("unavailable");
    expect((await resolveManager(pin, noCorepack("9.15.0"))).kind).toBe("unavailable");
  });

  test("a pin that cannot run re-reads the login-shell PATH and probes again (corepack installed since)", async () => {
    let installed = false;
    let refreshes = 0;
    const probe: ManagerProbe = {
      corepack: async () => (installed ? "/home/me/.local/bin/corepack" : null),
      version: async () => "9.15.0",
      refresh: async () => {
        refreshes += 1;
        installed = true;
        return true;
      },
    };
    expect(await resolveManager(pin, probe)).toEqual({ kind: "corepack", pin, corepack: "/home/me/.local/bin/corepack" });
    expect(refreshes).toBe(1);
    // A PATH that did not change: one probe, the mismatch stands.
    const unchanged: ManagerProbe = { ...noCorepack("9.15.0"), refresh: async () => false };
    expect(await resolveManager(pin, unchanged)).toEqual({ kind: "unavailable", pin, found: "9.15.0" });
  });

  test("the mismatch names the project and card, and its fix never collides with a global pnpm", async () => {
    const reason = await ensurePinnedManager({ kind: "unavailable", pin, found: "9.15.0" }, undefined, {
      project: "broworks",
      card: 'BRO-12 "Billing"',
    });
    expect(reason).toContain('in project broworks (card BRO-12 "Billing")');
    expect(reason).toContain("the project wants pnpm@10.18.2, the board has pnpm 9.15.0");
    expect(reason).toContain("`pnpm self-update`");
    expect(reason).not.toContain("npm install -g corepack");
    expect(mismatchReason(pin, null)).toContain("`npm install --global pnpm@latest`");
    const yarn = mismatchReason({ name: "yarn", version: "4.5.0", source: "packageManager" }, "1.22.0", { project: "p" });
    expect(yarn).toContain("`npm install --global --prefix ~/.local/corepack corepack`");
    expect(yarn).not.toContain("npm install -g corepack");
  });

  test("the merge checks of a self-switching pin get pnpm's switch on, nothing copied", async () => {
    const out = await sandboxedPinnedEnv({ kind: "self-switch", pin, found: "12.6.0" }, "/root", join(dir, "nowhere"), "/usr/bin", {
      ensure: async () => null,
      home: () => null,
    });
    expect(out).toEqual({ ok: true, env: { npm_config_manage_package_manager_versions: "true" } });
  });
});

describe("AFT-598 (review): a card's tree never picks the pnpm a self-switching install runs", () => {
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;
  const selfSwitch = () => Promise.resolve({ kind: "self-switch", pin, found: "12.6.0" } as const);
  const trees = (cardPin: string) => {
    n += 1;
    const root = join(dir, `ss-main${n}`);
    const cwd = join(dir, `ss-card${n}`);
    write(join(root, "package.json"), '{"packageManager":"pnpm@10.18.2"}\n');
    write(join(cwd, "package.json"), `{"packageManager":"${cardPin}"}\n`);
    return { root, cwd };
  };

  test("a card that changes packageManager: refused, nothing run outside the sandbox", async () => {
    const { root, cwd } = trees("pnpm@9.0.0");
    const runs: string[] = [];
    const out = await pinnedPnpmInstall({
      root,
      cwd,
      unpinned: "pnpm with current install",
      pinnedArgs: "install",
      resolveManager: selfSwitch,
      run: (_cwd, command) => Effect.sync(() => (runs.push(command), { kind: "passed" }) as CheckOutcome),
    });
    expect(out).toEqual({ kind: "failed", exitCode: null, tail: PIN_CHANGED_REASON, timedOut: false });
    expect(runs).toEqual([]);
  });

  test("a mismatch in a card's install names the project and card it was given", async () => {
    const { root, cwd } = trees("pnpm@10.18.2");
    const out = await pinnedPnpmInstall({
      root,
      cwd,
      unpinned: "pnpm with current install",
      pinnedArgs: "install",
      resolveManager: () => Promise.resolve({ kind: "unavailable", pin, found: "9.15.0" } as const),
      where: { project: "broworks", card: 'BRO-12 "Billing"' },
    });
    expect(out.kind === "failed" ? out.tail : "").toContain('in project broworks (card BRO-12 "Billing")');
  });
});

describe("sandboxedPinnedEnv: the merge checks run the pin offline, from a copy in the tree", () => {
  const pin = { name: "pnpm", version: "10.18.2", source: "packageManager" } as const;

  test("fetched first (outside the sandbox), copied into the tree, a shim first on PATH, corepack offline", async () => {
    n += 1;
    const home = join(dir, `cphome${n}`);
    const tree = join(dir, `tree${n}`);
    write(join(home, "v1", "pnpm", "10.18.2", "bin", "pnpm.cjs"), "// pnpm 10.18.2\n");
    mkdirSync(tree, { recursive: true });
    const ensured: string[] = [];
    const out = await sandboxedPinnedEnv({ kind: "corepack", pin, corepack: "/opt/corepack" }, "/root", tree, "/usr/bin", {
      ensure: async (_res, root) => (ensured.push(root), null),
      home: () => home,
    });
    const copy = join(tree, SANDBOX_COREPACK_DIR);
    expect(ensured).toEqual(["/root"]);
    expect(out).toEqual({
      ok: true,
      env: {
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        COREPACK_ENABLE_AUTO_PIN: "0",
        COREPACK_ENABLE_NETWORK: "0",
        COREPACK_HOME: copy,
        PATH: `${join(copy, "shims")}:/usr/bin`,
      },
    });
    expect(readFileSync(join(copy, "v1", "pnpm", "10.18.2", "bin", "pnpm.cjs"), "utf8")).toBe("// pnpm 10.18.2\n");
    expect(readFileSync(join(copy, "shims", "pnpm"), "utf8")).toBe('#!/bin/sh\nexec /opt/corepack pnpm@10.18.2 "$@"\n');
    // Made again each time: what a check wrote there is gone.
    write(join(copy, "planted"), "x");
    await sandboxedPinnedEnv({ kind: "corepack", pin, corepack: "/opt/corepack" }, "/root", tree, "/usr/bin", { ensure: async () => null, home: () => home });
    expect(existsSync(join(copy, "planted"))).toBe(false);
  });

  test("a pin that cannot run: not ok, the mismatch named; unpinned or on PATH: no change", async () => {
    const out = await sandboxedPinnedEnv({ kind: "unavailable", pin, found: "11.2.0" }, "/root", join(dir, "nowhere"));
    expect(out).toEqual({ ok: false, reason: mismatchReason(pin, "11.2.0") });
    expect(await sandboxedPinnedEnv({ kind: "unpinned" }, "/root", join(dir, "nowhere"))).toEqual({ ok: true, env: {} });
    expect(await sandboxedPinnedEnv({ kind: "on-path", pin }, "/root", join(dir, "nowhere"))).toEqual({ ok: true, env: {} });
  });
});

describe("the merge's dependency step follows the pin", () => {
  const setup = (pkg: string, mergePkg: string = pkg) => {
    n += 1;
    const root = join(dir, `root${n}`);
    const merge = join(dir, `merge${n}`);
    for (const [base, json] of [
      [root, pkg],
      [merge, mergePkg],
    ] as const) {
      write(join(base, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      write(join(base, "package.json"), json);
    }
    // The merge's lockfile differs from the checkout's: no clone, the install runs.
    write(join(merge, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# card\n");
    return { root, merge };
  };
  const prepare = (p: { root: string; merge: string }, probe: ManagerProbe, runs: Array<{ command: string; env: Record<string, string> }>) =>
    Effect.runPromise(
      prepareDependencies({
        root: p.root,
        mergePath: p.merge,
        mergedPackages: ["package.json"],
        mergedSymlinks: [],
        rootPackages: ["package.json"],
        resolveManager: (root) => resolveProjectManager(root, probe),
        ensureManager: async () => null,
        install: (_cwd, command, env) =>
          Effect.sync(() => {
            runs.push({ command, env });
            return { kind: "passed" } as CheckOutcome;
          }),
      }),
    );

  test("(a) packageManager pnpm@10.18.2: the install runs pnpm@10.18.2 through corepack", async () => {
    const p = setup('{"name":"x","packageManager":"pnpm@10.18.2"}\n');
    const runs: Array<{ command: string; env: Record<string, string> }> = [];
    expect(await prepare(p, corepackAt("/opt/corepack"), runs)).toEqual({ kind: "installed" });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.command).toBe(
      "/opt/corepack pnpm@10.18.2 install --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile" +
        " --config.modules-dir=node_modules --config.virtual-store-dir=node_modules/.pnpm",
    );
    expect(runs[0]!.env).toMatchObject({ COREPACK_HOME: join(dir, "data", "corepack"), COREPACK_ENABLE_DOWNLOAD_PROMPT: "0" });
  });

  test("(b) no packageManager field: today's command (the PATH's pnpm, `with current`)", async () => {
    const p = setup('{"name":"x"}\n');
    const runs: Array<{ command: string; env: Record<string, string> }> = [];
    expect(await prepare(p, corepackAt("/opt/corepack"), runs)).toEqual({ kind: "installed" });
    expect(runs).toEqual([{ command: INSTALL_COMMAND, env: {} }]);
  });

  test("a card that changes the pin: the owner's to merge, nothing runs", async () => {
    const p = setup('{"name":"x","packageManager":"pnpm@10.18.2"}\n', '{"name":"x","packageManager":"pnpm@9.0.0"}\n');
    const runs: Array<{ command: string; env: Record<string, string> }> = [];
    expect(await prepare(p, corepackAt("/opt/corepack"), runs)).toEqual({ kind: "failed", reason: CONFIG_CHANGED_REASON, blame: "owner" });
    expect(runs).toEqual([]);
  });

  test("main has no pin and the card adds one: the owner's to merge (a card never picks the binary the harness runs)", async () => {
    const p = setup('{"name":"x"}\n', '{"name":"x","packageManager":"pnpm@9.0.0"}\n');
    const runs: Array<{ command: string; env: Record<string, string> }> = [];
    expect(await prepare(p, corepackAt("/opt/corepack"), runs)).toEqual({ kind: "failed", reason: CONFIG_CHANGED_REASON, blame: "owner" });
    const engines = setup('{"name":"x"}\n', '{"name":"x","devEngines":{"packageManager":{"name":"pnpm","version":"9.0.0"}}}\n');
    expect(await prepare(engines, corepackAt("/opt/corepack"), runs)).toEqual({ kind: "failed", reason: CONFIG_CHANGED_REASON, blame: "owner" });
    expect(runs).toEqual([]);
  });

  test("no corepack and another pnpm on PATH: failed at once (the owner's), the mismatch named, nothing run", async () => {
    const p = setup('{"name":"x","packageManager":"pnpm@10.18.2"}\n');
    const runs: Array<{ command: string; env: Record<string, string> }> = [];
    const out = await Effect.runPromise(
      prepareDependencies({
        root: p.root,
        mergePath: p.merge,
        mergedPackages: ["package.json"],
        mergedSymlinks: [],
        rootPackages: ["package.json"],
        resolveManager: (root) => resolveProjectManager(root, noCorepack("9.15.0")),
        install: (_cwd, command, env) => Effect.sync(() => (runs.push({ command, env }), { kind: "passed" }) as CheckOutcome),
      }),
    );
    expect(out).toMatchObject({ kind: "failed", blame: "install" });
    expect(out.kind === "failed" ? out.reason : "").toContain("the project wants pnpm@10.18.2, the board has pnpm 9.15.0");
    expect(runs).toEqual([]);
  });
});

describe("(d) the profile shows the manager and version the board runs", () => {
  test("pinned: name, version, where it was read and how it runs; none: null", async () => {
    n += 1;
    const root = join(dir, `profile${n}`);
    write(join(root, "package.json"), '{"name":"x","packageManager":"pnpm@10.18.2"}\n');
    expect(await pinnedManagerView(root, corepackAt("/opt/corepack"))).toEqual({
      name: "pnpm",
      version: "10.18.2",
      source: "packageManager",
      runner: "corepack",
    });
    expect(await pinnedManagerView(root, noCorepack("9.15.0"))).toMatchObject({ runner: "unavailable" });
    write(join(root, "package.json"), '{"name":"x"}\n');
    expect(await pinnedManagerView(root, corepackAt("/opt/corepack"))).toBeNull();
  });
});
