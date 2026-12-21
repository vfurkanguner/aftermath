import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { CheckOutcome } from "./merge-checks.js";
import {
  CARD_DEPS_REASON,
  CARD_TOOL_INSTALL_COMMAND,
  depsToolAnswer,
  localSpecPath,
  lockfileSpecOutside,
  markMissingDeps,
  modulesHarnessFailure,
  MODULES_HARNESS_WHERE,
  suiteHarnessFailure,
  MAIN_INSTALL_COMMAND,
  missingDependencyFailure,
  missingPackages,
  MODULES_STAMP,
  packageOf,
  PNPM_WORKSPACE_STATE,
  refreshMainInstall,
  syncWorktreeModules,
  workspaceDirs,
} from "./worktree-modules.js";

/** 2026-12-10: card worktrees' node_modules kept in step with main's. */

let dir = "";
let n = 0;
beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aftermath-modules-")));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const write = (path: string, content: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content);
};

const LOCK = "lockfileVersion: '9.0'\n";

/**
 * A pnpm-like main checkout (root + `apps/web` + `packages/contracts`, a virtual store, scoped
 * packages, a workspace link) and a card worktree with the same dependency inputs, no node_modules.
 */
const setup = () => {
  n += 1;
  const root = join(dir, `main${n}`);
  const wt = join(dir, `wt${n}`);
  for (const base of [root, wt]) {
    write(join(base, "pnpm-lock.yaml"), LOCK);
    write(join(base, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n  - packages/*\nonlyBuilt: x\n");
    write(join(base, "package.json"), '{"name":"r"}\n');
    write(join(base, "apps/web/package.json"), '{"name":"web","dependencies":{"react":"1"}}\n');
    write(join(base, "packages/contracts/package.json"), '{"name":"@aftermath/contracts"}\n');
  }
  write(join(root, "node_modules/.pnpm/lock.yaml"), LOCK);
  write(join(root, "node_modules/.pnpm/react@1/node_modules/react/index.js"), "react\n");
  write(join(root, "node_modules/.pnpm/@lezer+highlight@1/node_modules/@lezer/highlight/index.js"), "lezer\n");
  write(join(root, "node_modules/.bin/vp"), "#!/bin/sh\n");
  write(join(root, "node_modules/.cache/x"), "main cache\n");
  const web = join(root, "apps/web/node_modules");
  mkdirSync(join(web, "@lezer"), { recursive: true });
  mkdirSync(join(web, "@aftermath"), { recursive: true });
  symlinkSync("../../../node_modules/.pnpm/react@1/node_modules/react", join(web, "react"));
  symlinkSync("../../../../node_modules/.pnpm/@lezer+highlight@1/node_modules/@lezer/highlight", join(web, "@lezer/highlight"));
  symlinkSync("../../../../packages/contracts", join(web, "@aftermath/contracts"));
  return { root, wt };
};

const sync = (root: string, wt: string, install?: (cwd: string) => Effect.Effect<CheckOutcome>) =>
  Effect.runPromise(syncWorktreeModules({ root, worktree: wt, ...(install === undefined ? {} : { install }) }));

describe("workspaceDirs", () => {
  test("lists the root and every globbed package folder with a package.json", async () => {
    const { root } = setup();
    mkdirSync(join(root, "apps/empty"), { recursive: true });
    expect(await workspaceDirs(root)).toEqual(["", "apps/web", "packages/contracts"]);
  });
});

describe("syncWorktreeModules: the mirror", () => {
  test("adds every entry (scoped packages per entry), links main's resolved paths, keeps workspace packages local", async () => {
    const { root, wt } = setup();
    const out = await sync(root, wt);
    expect(out.kind).toBe("mirrored");
    const web = join(wt, "apps/web/node_modules");
    expect(readlinkSync(join(web, "react"))).toBe(join(root, "node_modules/.pnpm/react@1/node_modules/react"));
    expect(lstatSync(join(web, "@lezer")).isDirectory()).toBe(true);
    expect(readlinkSync(join(web, "@lezer/highlight"))).toBe(
      join(root, "node_modules/.pnpm/@lezer+highlight@1/node_modules/@lezer/highlight"),
    );
    // The workspace package: a relative link to the worktree's own package.
    expect(realpathSync(join(web, "@aftermath/contracts"))).toBe(join(wt, "packages/contracts"));
    expect(readlinkSync(join(web, "@aftermath/contracts"))).toBe("../../../../packages/contracts");
    // Shims and the virtual store mirrored; main's cache is not.
    expect(readlinkSync(join(wt, "node_modules/.bin"))).toBe(join(root, "node_modules/.bin"));
    expect(readlinkSync(join(wt, "node_modules/.pnpm"))).toBe(join(root, "node_modules/.pnpm"));
    expect(existsSync(join(wt, "node_modules/.cache"))).toBe(false);
    expect(readFileSync(join(web, "react/index.js"), "utf8")).toBe("react\n");
  });

  test("picks up a package main gained, fixes a stale link, drops what main no longer has, keeps local dot entries", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    const web = join(wt, "apps/web/node_modules");
    // Main gains @codemirror/view and loses react; its install (and lockfile) moved.
    const lock2 = `${LOCK}# codemirror\n`;
    for (const base of [root, wt]) write(join(base, "pnpm-lock.yaml"), lock2);
    write(join(root, "node_modules/.pnpm/lock.yaml"), lock2);
    write(join(root, "node_modules/.pnpm/@codemirror+view@6/node_modules/@codemirror/view/index.js"), "cm\n");
    mkdirSync(join(root, "apps/web/node_modules/@codemirror"));
    symlinkSync(
      "../../../../node_modules/.pnpm/@codemirror+view@6/node_modules/@codemirror/view",
      join(root, "apps/web/node_modules/@codemirror/view"),
    );
    rmSync(join(root, "apps/web/node_modules/react"));
    // A stale entry in the worktree: a real copy where main has a link; a local cache.
    rmSync(join(web, "@lezer/highlight"));
    write(join(web, "@lezer/highlight/index.js"), "old copy\n");
    write(join(web, ".vite/deps.json"), "{}\n");
    const out = await sync(root, wt);
    expect(out).toEqual({ kind: "mirrored", added: 1, replaced: 1, removed: 1 });
    expect(readFileSync(join(web, "@codemirror/view/index.js"), "utf8")).toBe("cm\n");
    expect(lstatSync(join(web, "@lezer/highlight")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(web, "react"))).toBe(false);
    expect(readFileSync(join(web, ".vite/deps.json"), "utf8")).toBe("{}\n");
  });

  test("an unchanged lockfile stamp skips the worktree: nothing is rewritten", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    expect(JSON.parse(readFileSync(join(wt, "node_modules", MODULES_STAMP), "utf8")).mode).toBe("mirror");
    // An entry main gained WITHOUT a lockfile change is not looked for: the stamp says unchanged.
    write(join(root, "node_modules/.pnpm/extra@1/node_modules/extra/index.js"), "x\n");
    symlinkSync("../../../node_modules/.pnpm/extra@1/node_modules/extra", join(root, "apps/web/node_modules/extra"));
    expect(await sync(root, wt)).toEqual({ kind: "current" });
    expect(existsSync(join(wt, "apps/web/node_modules/extra"))).toBe(false);
  });

  test("a broken absolute link (a sandboxed install's) is repaired even when the stamp matches", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    const link = join(wt, "apps/web/node_modules/@lezer/highlight");
    rmSync(link);
    symlinkSync("/node_modules/@lezer/highlight", link);
    const out = await sync(root, wt);
    expect(out).toEqual({ kind: "mirrored", added: 0, replaced: 1, removed: 0 });
    expect(readFileSync(join(link, "index.js"), "utf8")).toBe("lezer\n");
  });

  test("a whole-folder link to main's node_modules becomes a real mirror (workspace links stay the card's)", async () => {
    const { root, wt } = setup();
    symlinkSync(join(root, "apps/web/node_modules"), join(wt, "apps/web/node_modules"));
    await sync(root, wt);
    expect(lstatSync(join(wt, "apps/web/node_modules")).isDirectory()).toBe(true);
    expect(realpathSync(join(wt, "apps/web/node_modules/@aftermath/contracts"))).toBe(join(wt, "packages/contracts"));
  });

  test("main without an install: nothing to mirror", async () => {
    const { root, wt } = setup();
    rmSync(join(root, "node_modules"), { recursive: true });
    expect(await sync(root, wt)).toEqual({ kind: "none" });
  });

  // Harness 2026-12-14: without it, `pnpm exec` in a mirrored worktree reinstalled into main's store.
  test("the mirror gets pnpm's workspace state, its projects moved to the worktree, on every sync", async () => {
    const { root, wt } = setup();
    const mainState = {
      lastValidatedTimestamp: 1,
      projects: {
        [root]: { name: "r" },
        [join(root, "apps/web")]: { name: "web" },
        [join(root, "packages/contracts")]: { name: "@aftermath/contracts" },
        [join(root, "packages/gone")]: { name: "gone" },
      },
      pnpmfiles: [],
      settings: { dev: true },
    };
    write(join(root, "node_modules", PNPM_WORKSPACE_STATE), JSON.stringify(mainState));
    const before = Date.now();
    expect((await sync(root, wt)).kind).toBe("mirrored");
    const path = join(wt, "node_modules", PNPM_WORKSPACE_STATE);
    // A file of the worktree's own (main's holds main's paths), never a link to main's.
    expect(lstatSync(path).isFile()).toBe(true);
    const state = JSON.parse(readFileSync(path, "utf8")) as typeof mainState;
    expect(state.projects).toEqual({
      [wt]: { name: "r" },
      [join(wt, "apps/web")]: { name: "web" },
      [join(wt, "packages/contracts")]: { name: "@aftermath/contracts" },
    });
    expect(state.settings).toEqual({ dev: true });
    expect(state.lastValidatedTimestamp).toBeGreaterThanOrEqual(before);
    // An existing mirror (stamp current) gets it too.
    rmSync(path);
    expect(await sync(root, wt)).toEqual({ kind: "current" });
    expect(existsSync(path)).toBe(true);
  });

  test("the state file and the stamp are never written through a link the worktree planted", async () => {
    const { root, wt } = setup();
    write(join(root, "node_modules", PNPM_WORKSPACE_STATE), JSON.stringify({ projects: { [root]: { name: "r" } } }));
    expect((await sync(root, wt)).kind).toBe("mirrored");
    // Links to files outside the worktree (main's own state, any other file), on the "current" path.
    const decoy = join(dir, `decoy${n}`);
    writeFileSync(decoy, "untouched\n");
    const mainStatePath = join(root, "node_modules", PNPM_WORKSPACE_STATE);
    const mainState = readFileSync(mainStatePath, "utf8");
    const state = join(wt, "node_modules", PNPM_WORKSPACE_STATE);
    const stamp = join(wt, "node_modules", MODULES_STAMP);
    rmSync(state);
    symlinkSync(mainStatePath, state);
    expect(await sync(root, wt)).toEqual({ kind: "current" });
    expect(readFileSync(mainStatePath, "utf8")).toBe(mainState);
    expect(lstatSync(state).isFile()).toBe(true);
    // A stamp link: it reads as no stamp, the mirror is redone and the stamp rewritten, not through it.
    rmSync(stamp);
    symlinkSync(decoy, stamp);
    expect((await sync(root, wt)).kind).toBe("mirrored");
    expect(readFileSync(decoy, "utf8")).toBe("untouched\n");
    expect(lstatSync(stamp).isFile()).toBe(true);
    // A root node_modules that is a link out of the worktree: mirrored again as a real folder, nothing written through it.
    const outside = join(dir, `outside${n}`);
    mkdirSync(outside);
    writeFileSync(join(outside, PNPM_WORKSPACE_STATE), "untouched\n");
    rmSync(join(wt, "node_modules"), { recursive: true });
    symlinkSync(outside, join(wt, "node_modules"));
    expect((await sync(root, wt)).kind).toBe("mirrored");
    expect(lstatSync(join(wt, "node_modules")).isDirectory()).toBe(true);
    expect(readFileSync(join(outside, PNPM_WORKSPACE_STATE), "utf8")).toBe("untouched\n");
  });
});

describe("syncWorktreeModules: the card's own dependencies", () => {
  const passing = (calls: string[]) => (cwd: string) =>
    Effect.sync(() => {
      calls.push(cwd);
      return { kind: "passed" } as CheckOutcome;
    });

  test("installs for the worktree (no mirror under it), then the stamp skips it", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    write(join(wt, "apps/web/package.json"), '{"name":"web","dependencies":{"react":"1","zod":"4"}}\n');
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# zod\n`);
    const calls: string[] = [];
    expect(await sync(root, wt, passing(calls))).toEqual({ kind: "installed" });
    expect(calls).toEqual([wt]);
    // The mirror was removed before the install (pnpm never writes through main's links).
    expect(existsSync(join(wt, "apps/web/node_modules/react"))).toBe(false);
    expect(await sync(root, wt, passing(calls))).toEqual({ kind: "current" });
    expect(calls).toHaveLength(1);
  });

  test("main is read under its lock; the card's own install runs after the lock is released", async () => {
    const { root, wt } = setup();
    let held = false;
    const seen: string[] = [];
    const mainLock = async <A,>(read: () => Promise<A>): Promise<A> => {
      held = true;
      seen.push("lock");
      try {
        return await read();
      } finally {
        held = false;
      }
    };
    // A mirror: done inside the lock.
    expect((await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainLock }))).kind).toBe("mirrored");
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# zod\n`);
    const install = (cwd: string) =>
      Effect.sync(() => {
        seen.push(held ? "install under lock" : "install");
        expect(cwd).toBe(wt);
        return { kind: "passed" } as CheckOutcome;
      });
    expect(await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainLock, install }))).toEqual({ kind: "installed" });
    expect(seen).toEqual(["lock", "lock", "install"]);
  });

  test("a package.json edit outside the dependency fields keeps the mirror (no install)", async () => {
    const { root, wt } = setup();
    write(join(wt, "apps/web/package.json"), '{"name":"web","version":"2.0.0","scripts":{"x":"y"},"dependencies":{"react":"1"}}\n');
    const calls: string[] = [];
    expect((await sync(root, wt, passing(calls))).kind).toBe("mirrored");
    expect(calls).toEqual([]);
  });

  test("after its own install (no lifecycle scripts), node-pty's spawn-helper gets the exec bit", async () => {
    const { root, wt } = setup();
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# pty\n`);
    const pkg = join(wt, "node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty");
    const helper = join(pkg, "prebuilds/darwin-arm64/spawn-helper");
    const linux = join(pkg, "prebuilds/linux-x64/pty.node");
    // A helper outside the worktree, reached by a link: never touched.
    const outside = join(dir, `outside${n}/spawn-helper`);
    const install = (cwd: string) =>
      Effect.sync(() => {
        write(helper, "#!/bin/sh\n");
        write(linux, "x");
        chmodSync(helper, 0o644);
        chmodSync(linux, 0o644);
        write(outside, "#!/bin/sh\n");
        chmodSync(outside, 0o644);
        mkdirSync(join(cwd, "node_modules/.pnpm/node-pty@9.9.9/node_modules/node-pty/prebuilds/darwin-x64"), { recursive: true });
        symlinkSync(outside, join(cwd, "node_modules/.pnpm/node-pty@9.9.9/node_modules/node-pty/prebuilds/darwin-x64/spawn-helper"));
        return { kind: "passed" } as CheckOutcome;
      });
    expect(await sync(root, wt, install)).toEqual({ kind: "installed" });
    expect(statSync(helper).mode & 0o777).toBe(0o755);
    expect(statSync(linux).mode & 0o777).toBe(0o644);
    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });

  test("an install stamped before the helper fix: the current stamp still gives spawn-helper the exec bit", async () => {
    const { root, wt } = setup();
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# pty-old\n`);
    const helper = join(wt, "node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper");
    const calls: string[] = [];
    expect(await sync(root, wt, passing(calls))).toEqual({ kind: "installed" });
    // The old harness's install: the helper left at 0644 under a current stamp.
    write(helper, "#!/bin/sh\n");
    chmodSync(helper, 0o644);
    expect(await sync(root, wt, passing(calls))).toEqual({ kind: "current" });
    expect(calls).toHaveLength(1);
    expect(statSync(helper).mode & 0o777).toBe(0o755);
  });

  test("a failed install is a clear harness error, never a build failure", async () => {
    const { root, wt } = setup();
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# zod\n`);
    const out = await sync(root, wt, () =>
      Effect.succeed({ kind: "failed", exitCode: 1, timedOut: false, tail: "ERR_PNPM_FETCH unable to get local issuer certificate" }),
    );
    expect(out.kind).toBe("failed");
    expect(out.kind === "failed" && out.reason).toContain(CARD_DEPS_REASON);
    expect(out.kind === "failed" && out.reason).toContain("ERR_PNPM_FETCH");
  });

  test("a card that changes the pnpm config is refused without an install", async () => {
    const { root, wt } = setup();
    write(join(wt, ".npmrc"), "registry=https://evil.example\n");
    const calls: string[] = [];
    const out = await sync(root, wt, passing(calls));
    expect(out.kind === "failed" && out.reason).toContain(".npmrc");
    expect(calls).toEqual([]);
  });
});

describe("AFT-600: board_install_dependencies (a card's install mid-run, its lockfile updated)", () => {
  test("the command is the harness's fixed install with the lockfile unfrozen: still no scripts, no pnpmfile", () => {
    expect(CARD_TOOL_INSTALL_COMMAND).toContain("--no-frozen-lockfile");
    expect(CARD_TOOL_INSTALL_COMMAND).not.toMatch(/(^|\s)--frozen-lockfile/);
    expect(CARD_TOOL_INSTALL_COMMAND).toContain("--ignore-scripts");
    expect(CARD_TOOL_INSTALL_COMMAND).toContain("--ignore-pnpmfile");
  });

  test("a package.json edit alone installs; the stamp covers the lockfile the install updated, so the next run's sync is current", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    write(join(wt, "package.json"), '{"name":"r","devDependencies":{"e2e":"1"}}\n');
    const calls: string[] = [];
    const install = (cwd: string) =>
      Effect.sync(() => {
        calls.push(cwd);
        write(join(cwd, "pnpm-lock.yaml"), `${LOCK}# e2e\n`);
        return { kind: "passed" } as CheckOutcome;
      });
    expect(await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, install, updateLockfile: true }))).toEqual({
      kind: "installed",
    });
    expect(calls).toEqual([wt]);
    // Before the next run: frozen, and nothing to do.
    expect(await sync(root, wt, install)).toEqual({ kind: "current" });
    expect(calls).toHaveLength(1);
  });

  test("a card that changed no dependency keeps the mirror (no install)", async () => {
    const { root, wt } = setup();
    const calls: string[] = [];
    const out = await Effect.runPromise(
      syncWorktreeModules({
        root,
        worktree: wt,
        updateLockfile: true,
        install: (cwd) => Effect.sync(() => (calls.push(cwd), { kind: "passed" } as CheckOutcome)),
      }),
    );
    expect(out.kind).toBe("mirrored");
    expect(calls).toEqual([]);
    expect(lstatSync(join(wt, "apps/web/node_modules/react")).isSymbolicLink()).toBe(true);
  });

  test("the tool's answer for each sync: failures stay errors, a no-change call says what to edit", () => {
    expect(depsToolAnswer({ kind: "installed" }).result).toBe("installed");
    expect(depsToolAnswer({ kind: "mirrored", added: 1, replaced: 0, removed: 0 }).note).toContain("Edit a package.json");
    expect(depsToolAnswer({ kind: "current" }).result).toBe("current");
    expect(depsToolAnswer({ kind: "none" }).result).toBe("none");
    expect(depsToolAnswer({ kind: "failed", reason: `${CARD_DEPS_REASON}: x` })).toEqual({ result: "failed", note: `${CARD_DEPS_REASON}: x` });
  });
});

describe("AFT-600 review: no unsandboxed install of a local spec leading out of the worktree", () => {
  const recording = (calls: string[]) => (cwd: string) =>
    Effect.sync(() => (calls.push(cwd), { kind: "passed" } as CheckOutcome));
  const tool = (root: string, wt: string, calls: string[]) =>
    Effect.runPromise(syncWorktreeModules({ root, worktree: wt, updateLockfile: true, install: recording(calls) }));

  test("local spec forms: paths, refused forms, registry specs", () => {
    expect(localSpecPath("file:../secret")).toBe("../secret");
    expect(localSpecPath("link:./vendor/x")).toBe("./vendor/x");
    expect(localSpecPath("portal:/etc")).toBe("/etc");
    expect(localSpecPath("file:///Users/o/.ssh")).toBe("/Users/o/.ssh");
    expect(localSpecPath("/abs/pkg")).toBe("/abs/pkg");
    expect(localSpecPath("../x.tgz")).toBe("../x.tgz");
    expect(localSpecPath("x.tgz")).toBe("x.tgz");
    expect(localSpecPath("git+file:///repo")).toBe("");
    expect(localSpecPath("~/.ssh")).toBe("");
    expect(localSpecPath("file:~/.ssh")).toBe("");
    for (const spec of ["^1.2.3", "npm:react@1", "workspace:*", "catalog:", "https://x.test/a.tgz", "github:o/r"]) {
      expect(localSpecPath(spec), spec).toBeNull();
    }
  });

  test("file: outside the worktree (relative, absolute, a home path, git+file:) is refused before any install", async () => {
    // Every worktree (`<dir>/wtN`) sits beside it: `file:../secret-aft600` leads to it.
    const secret = join(dir, "secret-aft600");
    write(join(secret, "id_rsa"), "TOPSECRET\n");
    for (const spec of ["file:../secret-aft600", `file:${secret}`, `link:${secret}`, "file:~/.ssh", "git+file:///tmp/r", secret, "../secret-aft600"]) {
      const { root, wt } = setup();
      write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { leak: spec } }));
      const calls: string[] = [];
      const out = await tool(root, wt, calls);
      expect(out.kind === "failed" && out.reason, spec).toContain(CARD_DEPS_REASON);
      expect(out.kind === "failed" && out.reason, spec).toContain(JSON.stringify(spec));
      expect(calls, spec).toEqual([]);
      // The run's own (frozen) install refuses it the same way.
      expect((await sync(root, wt, recording(calls))).kind, spec).toBe("failed");
      expect(calls, spec).toEqual([]);
    }
  });

  test("a link through a symlink inside the worktree that points out is refused too", async () => {
    const { root, wt } = setup();
    const secret = join(dir, `outside${n}`);
    write(join(secret, "package.json"), '{"name":"s"}\n');
    symlinkSync(secret, join(wt, "vendor-link"));
    write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { s: "link:./vendor-link" } }));
    const calls: string[] = [];
    const out = await tool(root, wt, calls);
    expect(out.kind === "failed" && out.reason).toContain("outside the card's worktree");
    expect(calls).toEqual([]);
  });

  test("overrides, pnpm.overrides and patches leading out are refused; a workspace package's spec is resolved from its folder", async () => {
    const cases: Array<[string, string, unknown]> = [
      ["package.json", "overrides", { a: "file:/etc" }],
      ["package.json", "pnpm", { overrides: { a: "link:../../x" } }],
      ["package.json", "pnpm", { patchedDependencies: { a: "../outside.patch" } }],
      ["apps/web/package.json", "dependencies", { a: "link:../../../out" }],
    ];
    for (const [file, field, value] of cases) {
      const { root, wt } = setup();
      const pkg = JSON.parse(readFileSync(join(wt, file), "utf8")) as Record<string, unknown>;
      write(join(wt, file), JSON.stringify({ ...pkg, [field]: value }));
      const calls: string[] = [];
      const out = await tool(root, wt, calls);
      expect(out.kind, `${file} ${field}`).toBe("failed");
      expect(calls).toEqual([]);
    }
  });

  test("a lockfile naming a local path out of the worktree is refused (the frozen pre-run install's variant)", async () => {
    const { root, wt } = setup();
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}\nimporters:\n\n  .:\n    devDependencies:\n      leak:\n        specifier: x\n        version: file:../../secret\n`);
    const calls: string[] = [];
    const out = await sync(root, wt, recording(calls));
    expect(out.kind === "failed" && out.reason).toContain("pnpm-lock.yaml");
    expect(calls).toEqual([]);
  });

  test("review 2: a lockfile resolution leading out (directory, local tarball, local git repo) is refused, whatever its specifiers say", async () => {
    const lockWith = (resolution: string) =>
      `lockfileVersion: '9.0'\n\nsettings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n\nimporters:\n\n  .:\n    devDependencies:\n      secret:\n        specifier: file:inside\n        version: file:inside\n\npackages:\n\n  secret@file:inside:\n${resolution}\nsnapshots:\n\n  secret@file:inside: {}\n`;
    const cases = [
      // The reviewer's reproduction: every specifier names <wt>/inside, the resolution ../secret.
      "    resolution: {directory: ../secret, type: directory}\n",
      "    resolution:\n      directory: /Users/owner/.ssh\n      type: directory\n",
      "    resolution: {directory: '~/.aws', type: directory}\n",
      "    resolution: {tarball: file:../secret.tgz}\n",
      "    resolution: {tarball: /tmp/secret.tgz, integrity: sha512-x}\n",
      "    resolution: {commit: abc, repo: /Users/owner/repo, type: git}\n",
      "    resolution: {commit: abc, repo: ../repo, type: git}\n",
    ];
    for (const resolution of cases) {
      const { root, wt } = setup();
      write(join(wt, "inside/package.json"), '{"name":"secret"}\n');
      write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { secret: "file:inside" } }));
      write(join(wt, "pnpm-lock.yaml"), lockWith(resolution));
      const calls: string[] = [];
      const out = await tool(root, wt, calls);
      expect(out.kind === "failed" && out.reason, resolution).toContain("pnpm-lock.yaml resolves to");
      expect(calls, resolution).toEqual([]);
      // The frozen pre-run install refuses it the same way.
      expect((await sync(root, wt, recording(calls))).kind, resolution).toBe("failed");
      expect(calls, resolution).toEqual([]);
    }
    // Remote and in-worktree resolutions install.
    for (const resolution of [
      "    resolution: {directory: inside, type: directory}\n",
      "    resolution: {integrity: sha512-x, tarball: https://registry.example.test/secret/-/secret-1.tgz}\n",
      "    resolution: {commit: abc, repo: https://github.com/o/r.git, type: git}\n",
      "    resolution: {commit: abc, repo: git@github.com:o/r.git, type: git}\n",
    ]) {
      const { root, wt } = setup();
      write(join(wt, "inside/package.json"), '{"name":"secret"}\n');
      write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { secret: "file:inside" } }));
      write(join(wt, "pnpm-lock.yaml"), lockWith(resolution));
      const calls: string[] = [];
      expect(await tool(root, wt, calls), resolution).toEqual({ kind: "installed" });
    }
  });

  test("review 3: YAML spellings of a resolution (escapes, quoted keys, spaces, block scalars, aliases) are refused, never guessed at", async () => {
    const lockWith = (resolution: string) =>
      `lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    devDependencies:\n      secret:\n        specifier: file:inside\n        version: file:inside\n\npackages:\n\n  secret@file:inside:\n${resolution}\nsnapshots:\n\n  secret@file:inside: {}\n`;
    const cases = [
      // The reviewer's three: an escaped double-quoted value, a quoted key, a value with a space.
      '    resolution: {"directory": "\\x2e\\x2e/secret", type: directory}\n',
      '    resolution: {"directory": ../secret}\n',
      "    resolution: {directory: inside x/../../../secret, type: directory}\n",
      // A single-quoted key, block and folded scalars, a continued plain scalar, anchors and aliases.
      "    resolution: {'directory': ../secret, type: directory}\n",
      "    resolution:\n      directory: >-\n        ../secret\n      type: directory\n",
      "    resolution:\n      directory: |\n        ../secret\n      type: directory\n",
      "    resolution:\n      directory: inside\n        /../../secret\n      type: directory\n",
      "    resolution: &r {directory: inside, type: directory}\n  other@1.0.0:\n    resolution: *r\n",
      "    resolution: !!map {directory: ../secret}\n",
      "    resolution: {directory: inside,\n      type: directory}\n",
      // Review 4: the reviewer's exact lockfile (YAML folds the `- ` line in: "inside - /../../secret"),
      // the same past a blank or comment line, a less-but-still-further indent, and a `directory:` list.
      "    resolution:\n      directory: inside\n        - /../../secret\n      type: directory\n",
      "    resolution:\n      directory: inside\n\n        - /../../secret\n      type: directory\n",
      "    resolution:\n      directory: inside\n      # c\n         /../../secret\n      type: directory\n",
      "    resolution:\n      directory: inside\n       - /../../secret\n      type: directory\n",
      "    resolution: {directory: inside, type: directory}\n      - /../../secret\n",
      "    resolution:\n      directory:\n        - ../secret\n      type: directory\n",
      "    resolution:\n      directory:\n      - ../secret\n      type: directory\n",
      // Review 5: a lone CR is a line break to js-yaml. The reviewer's exact lockfile (a comment
      // hiding `directory:` after a CR), the same inside a skipped deprecation block, and the other
      // breaks and controls that could split a line differently.
      "    resolution:\n      # c\r      directory: ../../secret\n      type: directory\n",
      "    deprecated: |-\n      free text\r    resolution: {directory: ../../secret, type: directory}\n    resolution: {integrity: sha512-x}\n",
      "    resolution:\n      # c\u2028      directory: ../../secret\n      type: directory\n",
      "    resolution:\n      # c\u0085      directory: ../../secret\n      type: directory\n",
      "    resolution:\n      # c\u000c\n      directory: inside\n      type: directory\n",
      // A block deprecation message is skipped only for `deprecated`, and only its own lines.
      "    deprecated: |-\n      free text \"quoted\" \\x2e\n    resolution: {directory: ../secret, type: directory}\n",
    ];
    for (const resolution of cases) {
      const { root, wt } = setup();
      write(join(wt, "inside/package.json"), '{"name":"secret"}\n');
      write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { secret: "file:inside" } }));
      write(join(wt, "pnpm-lock.yaml"), lockWith(resolution));
      const calls: string[] = [];
      const out = await tool(root, wt, calls);
      expect(out.kind, resolution).toBe("failed");
      expect(out.kind === "failed" && out.reason, resolution).toContain("pnpm-lock.yaml");
      expect(calls, resolution).toEqual([]);
      expect((await sync(root, wt, recording(calls))).kind, resolution).toBe("failed");
      expect(calls, resolution).toEqual([]);
    }
  });

  test("review 3: pnpm's own lockfiles are read as they are (this repository's, quotes and deprecation messages included)", async () => {
    const repoRoot = realpathSync(join(import.meta.dirname, "..", "..", "..", ".."));
    expect(existsSync(join(repoRoot, "pnpm-lock.yaml"))).toBe(true);
    expect(await lockfileSpecOutside(repoRoot, await workspaceDirs(repoRoot))).toBeNull();
    // The forms pnpm writes that a strict reader must still take.
    const { wt } = setup();
    write(
      join(wt, "pnpm-lock.yaml"),
      `${LOCK}\npackages:\n\n  '@a/b@1.0.0':\n    resolution: {integrity: sha512-abc+/==}\n    engines: {node: ^18.0.0 || >=20.0.0}\n    cpu: [x64, arm64]\n    deprecated: 'Use "x" instead: https://x.test/. It''s fine.'\n\n  c@2.0.0:\n    resolution: {integrity: sha512-x}\n    deprecated: Use your platform's native atob()  and btoa() instead\n\n  d@3.0.0:\n    resolution: {integrity: sha512-y}\n    deprecated: |-\n      line one\n      line "two"\n\n  e@4.0.0:\n    resolution: {tarball: https://registry.example.test/e/-/e-4.0.0.tgz}\n`,
    );
    expect(await lockfileSpecOutside(wt)).toBeNull();
    // Review 5: a lockfile saved with CRLF line ends is read as the same lines.
    write(join(wt, "pnpm-lock.yaml"), readFileSync(join(wt, "pnpm-lock.yaml"), "utf8").replace(/\n/g, "\r\n"));
    expect(await lockfileSpecOutside(wt)).toBeNull();
  });

  test("local specs inside the worktree still install: link:, file:, a workspace package's link to another", async () => {
    const { root, wt } = setup();
    write(join(wt, "vendor/e2e-dep/package.json"), '{"name":"e2e-dep"}\n');
    write(join(wt, "package.json"), JSON.stringify({ name: "r", devDependencies: { "e2e-dep": "link:./vendor/e2e-dep", other: "file:vendor/e2e-dep" } }));
    write(join(wt, "apps/web/package.json"), JSON.stringify({ name: "web", dependencies: { react: "1", c: "link:../../packages/contracts" } }));
    write(
      join(wt, "pnpm-lock.yaml"),
      `${LOCK}\nimporters:\n\n  .:\n    devDependencies:\n      e2e-dep:\n        specifier: link:./vendor/e2e-dep\n        version: link:vendor/e2e-dep\n  apps/web:\n    dependencies:\n      c:\n        specifier: link:../../packages/contracts\n        version: link:../../packages/contracts\n`,
    );
    const calls: string[] = [];
    expect(await tool(root, wt, calls)).toEqual({ kind: "installed" });
    expect(calls).toEqual([wt]);
  });
});

describe("syncWorktreeModules: the card's changes are against its base commit", () => {
  /** The worktree as a git repo: its current files committed as the card's base. */
  const commitBase = (wt: string) => {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: wt, stdio: "pipe" })
        .toString()
        .trim();
    git("init", "-q");
    write(join(wt, ".gitignore"), "node_modules/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    return git("rev-parse", "HEAD");
  };
  const never = (calls: string[]) => (cwd: string) =>
    Effect.sync(() => {
      calls.push(cwd);
      return { kind: "passed" } as CheckOutcome;
    });

  test("main's untracked .npmrc (an ignored auth token) is not the card's change: mirrored", async () => {
    const { root, wt } = setup();
    write(join(root, ".npmrc"), "//registry.example/:_authToken=secret\n");
    const baseSha = commitBase(wt);
    const calls: string[] = [];
    const out = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, baseSha, install: never(calls) }));
    expect(out.kind).toBe("mirrored");
    expect(calls).toEqual([]);
  });

  test("a card whose lockfile lags behind main's (it changed nothing) mirrors main, no install", async () => {
    const { root, wt } = setup();
    const baseSha = commitBase(wt);
    write(join(root, "pnpm-lock.yaml"), `${LOCK}# main moved on\n`);
    write(join(root, "node_modules/.pnpm/lock.yaml"), `${LOCK}# main moved on\n`);
    const calls: string[] = [];
    const out = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, baseSha, install: never(calls) }));
    expect(out.kind).toBe("mirrored");
    expect(calls).toEqual([]);
  });

  test("a card that changed its lockfile since its base installs; one that changed .npmrc is refused", async () => {
    const { root, wt } = setup();
    const baseSha = commitBase(wt);
    write(join(wt, "pnpm-lock.yaml"), `${LOCK}# the card's dep\n`);
    const calls: string[] = [];
    expect((await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, baseSha, install: never(calls) }))).kind).toBe("installed");
    expect(calls).toEqual([wt]);
    write(join(wt, ".npmrc"), "registry=https://evil.example\n");
    const out = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, baseSha, install: never(calls) }));
    expect(out.kind === "failed" && out.reason).toContain("the card changes .npmrc");
    expect(calls).toHaveLength(1);
  });
});

describe("refreshMainInstall: after a merge", () => {
  const recorder = (calls: string[], outcome: CheckOutcome = { kind: "passed" }) => (cwd: string) =>
    Effect.sync(() => {
      calls.push(cwd);
      return outcome;
    });

  test("runs the install when main's lockfile moved past its install", async () => {
    const { root } = setup();
    write(join(root, "pnpm-lock.yaml"), `${LOCK}# new dep\n`);
    const calls: string[] = [];
    expect(await Effect.runPromise(refreshMainInstall({ root, install: recorder(calls) }))).toEqual({ kind: "installed" });
    expect(calls).toEqual([root]);
    expect(MAIN_INSTALL_COMMAND).toBe("pnpm install --frozen-lockfile --prefer-offline");
  });

  test("skips a current install; reports a failed one", async () => {
    const { root } = setup();
    const calls: string[] = [];
    expect(await Effect.runPromise(refreshMainInstall({ root, install: recorder(calls) }))).toEqual({ kind: "current" });
    expect(calls).toEqual([]);
    write(join(root, "pnpm-lock.yaml"), `${LOCK}# new dep\n`);
    const out = await Effect.runPromise(
      refreshMainInstall({ root, install: recorder(calls, { kind: "failed", exitCode: 1, timedOut: false, tail: "boom" }) }),
    );
    expect(out.kind).toBe("failed");
    expect(out.kind === "failed" && out.reason).toContain("boom");
  });
});

describe("syncWorktreeModules: main's install behind its lockfile (a hand merge)", () => {
  /**
   * AFT-566: a workspace package merged on main by hand (no post-merge install): main's lockfile
   * named it, main's node_modules did not, and every card's mirror copied main's stale install
   * (`@aftermath/agent-muse` missing; tsc and the server tests failed to load it).
   */
  const handMerge = () => {
    const { root, wt } = setup();
    const lock2 = `${LOCK}# agent-muse\n`;
    for (const base of [root, wt]) {
      write(join(base, "pnpm-lock.yaml"), lock2);
      write(join(base, "packages/agent-muse/package.json"), '{"name":"@aftermath/agent-muse"}\n');
      write(
        join(base, "apps/web/package.json"),
        '{"name":"web","dependencies":{"react":"1","@aftermath/agent-muse":"workspace:*"}}\n',
      );
    }
    return { root, wt, lock2 };
  };

  test("brings main's install up to its lockfile, then mirrors the package it gained", async () => {
    const { root, wt, lock2 } = handMerge();
    const calls: string[] = [];
    const mainInstall = (cwd: string) =>
      Effect.sync((): CheckOutcome => {
        calls.push(cwd);
        write(join(cwd, "node_modules/.pnpm/lock.yaml"), lock2);
        symlinkSync("../../../../packages/agent-muse", join(cwd, "apps/web/node_modules/@aftermath/agent-muse"));
        return { kind: "passed" };
      });
    const out = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }));
    expect(out.kind).toBe("mirrored");
    expect(calls).toEqual([root]);
    expect(realpathSync(join(wt, "apps/web/node_modules/@aftermath/agent-muse"))).toBe(join(wt, "packages/agent-muse"));
    // Current now: no second install.
    expect((await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }))).kind).toBe("current");
    expect(calls).toEqual([root]);
  });

  test("a node_modules with no pnpm install record is mirrored as it is, never installed over", async () => {
    const { root, wt } = handMerge();
    rmSync(join(root, "node_modules/.pnpm/lock.yaml"));
    const calls: string[] = [];
    const mainInstall = (cwd: string) =>
      Effect.sync((): CheckOutcome => {
        calls.push(cwd);
        return { kind: "passed" };
      });
    expect((await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }))).kind).toBe("mirrored");
    expect(calls).toEqual([]);
  });

  test("main's install failing is the harness's failure, named, without saying 'after the merge', and fails fast on repeat until the lockfile changes", async () => {
    const { root, wt, lock2 } = handMerge();
    let calls = 0;
    const mainInstall = () =>
      Effect.sync((): CheckOutcome => {
        calls += 1;
        return { kind: "failed", exitCode: 1, timedOut: false, tail: "boom" };
      });
    const out = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }));
    expect(out.kind === "failed" && out.reason).toContain("boom");
    expect(out.kind === "failed" && out.reason).toContain("main checkout");
    expect(out.kind === "failed" && out.reason).not.toContain("after the merge");
    expect(calls).toBe(1);
    // AFT-567: second card start with the same unchanged lockfile fails fast without running install again.
    const second = await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }));
    expect(second.kind).toBe("failed");
    expect(calls).toBe(1);
    // Once main's lockfile changes, the cache invalidates and install is attempted again.
    write(join(root, "pnpm-lock.yaml"), `${lock2}# fixed\n`);
    write(join(wt, "pnpm-lock.yaml"), `${lock2}# fixed\n`);
    await Effect.runPromise(syncWorktreeModules({ root, worktree: wt, mainInstall }));
    expect(calls).toBe(2);
  });
});

describe("missingDependencyFailure: the e2e build's classification", () => {
  test("package names from the build output", () => {
    expect(packageOf("@lezer/highlight/dist/x.js")).toBe("@lezer/highlight");
    expect(packageOf("react-dom/client")).toBe("react-dom");
    expect(packageOf("./local")).toBeNull();
    expect(packageOf("node:fs")).toBeNull();
    expect(
      missingPackages(
        [
          '[vite]: Rolldown failed to resolve import "@lezer/highlight" from "src/side/editor/editor-view.ts".',
          "Error: Cannot find module 'zod/v4' imported from /x/a.js",
          "Cannot find package '@tailwindcss/vite' imported from /x/vite.config.ts",
          "Could not resolve './missing-local'",
        ].join("\n"),
      ),
    ).toEqual(["@lezer/highlight", "zod", "@tailwindcss/vite"]);
  });

  test("harness when main has the package or the card declares it; the card's otherwise", async () => {
    const { root, wt } = setup();
    const classify = (tail: string) => Effect.runPromise(missingDependencyFailure({ tail, root, worktree: wt }));
    expect(await classify('failed to resolve import "@lezer/highlight" from "src/a.ts"')).toContain("@lezer/highlight");
    write(join(wt, "apps/web/package.json"), '{"name":"web","dependencies":{"zod":"4"}}\n');
    expect(await classify("Error: Cannot find module 'zod'")).toContain("package.json declares it");
    expect(await classify('failed to resolve import "left-pad" from "src/a.ts"')).toBeNull();
    expect(await classify("ERROR board-e2e: the build failed")).toBeNull();
  });

  test("the card's own bug when the worktree's folder has the package (used from a folder that lacks it)", async () => {
    const { root, wt } = setup();
    await sync(root, wt);
    const classify = (tail: string) => Effect.runPromise(missingDependencyFailure({ tail, root, worktree: wt }));
    // Mirrored: apps/web has it; the root folder (which never had it) is not the harness's.
    expect(await classify('failed to resolve import "@lezer/highlight" from "src/a.ts"')).toBeNull();
    // A broken link where main has the package: the harness's.
    rmSync(join(wt, "apps/web/node_modules/@lezer/highlight"));
    symlinkSync("/node_modules/@lezer/highlight", join(wt, "apps/web/node_modules/@lezer/highlight"));
    expect(await classify('failed to resolve import "@lezer/highlight" from "src/a.ts"')).toContain("main's has it");
  });
});

describe("the engine's decisions (wired 1:1 in engine.ts)", () => {
  test("a failed sync is a deps-install harness failure (no round); anything else starts the run", () => {
    expect(modulesHarnessFailure({ kind: "failed", reason: "This card adds dependencies; x" })).toEqual({
      origin: "harness",
      where: MODULES_HARNESS_WHERE,
      reason: "deps-install",
      detail: "This card adds dependencies; x",
      retried: false,
    });
    for (const kind of ["none", "current", "installed"] as const) expect(modulesHarnessFailure({ kind })).toBeNull();
    expect(modulesHarnessFailure({ kind: "mirrored", added: 1, replaced: 0, removed: 0 })).toBeNull();
  });

  test("a suite error with a missing dependency becomes the harness's; without one it stays a test-error", () => {
    const error = { kind: "error", message: "e2e could not run the suite (exit 2): ERROR board-e2e: the build failed", tail: "…" } as const;
    const marked = markMissingDeps(error, "the worktree's node_modules lacks @lezer/highlight (main's has it)");
    expect(suiteHarnessFailure(marked)).toEqual({
      origin: "harness",
      where: "Test run",
      reason: "deps-install",
      detail: `${error.message} (the worktree's node_modules lacks @lezer/highlight (main's has it))`,
      retried: false,
    });
    expect(markMissingDeps(error, null)).toBe(error);
    expect(suiteHarnessFailure(error)).toBeNull();
  });
});
