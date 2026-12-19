// Card worktrees keep node_modules in step with main (board card, 2026-12-10). After a merge added
// packages, every other card's e2e build failed: main was not re-installed, the card worktrees'
// mirrors of main's node_modules never got the new entries, and one held a broken absolute link.
//
// How this can fail (written before the test):
// - a card run starts with no node_modules in its worktree, or a copy that goes stale;
// - a package main gained later never appears in an existing worktree;
// - a broken absolute link (`/node_modules/...`, a sandboxed install's) survives the next run;
// - a merge that changes the lockfile leaves main's install behind (every mirror's source), or a
//   failing install there goes unseen.
//
// Unit coverage (adds / fixes / drops, the stamp, the card's own install, the classification of a
// missing import) is in packages/server/src/kanban/worktree-modules.test.ts and merge-one.test.ts;
// this spec drives the real app: a card run's start, and the merge queue's post-merge install.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, column, git, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import {
  PIPELINE_ENV,
  PIPELINE_FIXTURES_DIR,
  PIPELINE_TURN_MS,
  pipelineDetail,
  runsOf,
  setBoardSettings,
  threadOfCard,
  waitRuns,
} from "./helpers/pipeline";
import { storedEvents, waitTurnEnd } from "./helpers/phase9";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const LOCKFILE = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";
const STAMP = ".aftermath-modules";

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

/** A pnpm-style package in main's virtual store, linked at `node_modules/<name>` (scoped names too). */
function addMainPackage(repo: string, name: string): string {
  const store = join(repo, "node_modules", ".pnpm", `${name.replace("/", "+")}@1`, "node_modules", name);
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, "index.js"), `module.exports = ${JSON.stringify(name)};\n`);
  const link = join(repo, "node_modules", name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(repo, "node_modules", ".pnpm", `${name.replace("/", "+")}@1`, "node_modules", name), link);
  return realpathSync(store);
}

/** The app closed: the checkout becomes a committed pnpm project with a current install of its own. */
function makePnpmCheckout(e: P13Env, extra: Record<string, string> = {}): string {
  const repo = realpathSync(e.repo);
  const files = { "package.json": '{"name":"p13-modules","version":"1.0.0","private":true}\n', "pnpm-lock.yaml": LOCKFILE, ...extra };
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git(repo, "add", ...Object.keys(files));
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "pnpm project");
  mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), LOCKFILE);
  return repo;
}

function worktreeOf(dataDir: string, cardId: string): string | null {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT path FROM worktrees WHERE card_id = ?").get(cardId) as { path: string } | undefined;
    return row?.path ?? null;
  } finally {
    db.close();
  }
}

test("worktree-modules-a-card-run-mirrors-main-and-repairs-a-broken-link", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  let e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await closeP13(tr, e);
  const repo = makePnpmCheckout(e);
  const dep = addMainPackage(repo, "dep");
  const highlight = addMainPackage(repo, "@lezer/highlight");
  e = await relaunchP13(tr, e);

  // An implement run: the harness mirrors main's node_modules into the card's worktree first.
  const c = await rpcCard(e.page, e.projectId, "echo-options modules mirror");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:completed");
  const wt = worktreeOf(e.dataDir, c.id);
  expect(wt).not.toBeNull();
  const nm = join(wt!, "node_modules");
  expect(lstatSync(nm).isDirectory()).toBe(true);
  expect(lstatSync(nm).isSymbolicLink()).toBe(false);
  // Links to main's resolved entries; a scope is a real folder with one link per package.
  expect(readlinkSync(join(nm, "dep"))).toBe(dep);
  expect(lstatSync(join(nm, "@lezer")).isDirectory()).toBe(true);
  expect(readlinkSync(join(nm, "@lezer", "highlight"))).toBe(highlight);
  expect(readFileSync(join(nm, "@lezer", "highlight", "index.js"), "utf8")).toContain("@lezer/highlight");
  expect(JSON.parse(readFileSync(join(nm, STAMP), "utf8")).mode).toBe("mirror");

  // Between runs: a sandboxed install attempt leaves a broken absolute link; main gains a package
  // and its install moves on (pnpm's record of it), while `dep` goes away from main.
  rmSync(join(nm, "@lezer", "highlight"));
  symlinkSync("/node_modules/@lezer/highlight", join(nm, "@lezer", "highlight"));
  const view = addMainPackage(repo, "@codemirror/view");
  rmSync(join(repo, "node_modules", "dep"));
  // Main's lockfile moves with it (AFT-566: an install behind its lockfile is re-run first).
  writeFileSync(join(repo, "pnpm-lock.yaml"), `${LOCKFILE}# @codemirror/view\n`);
  writeFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), `${LOCKFILE}# @codemirror/view\n`);

  // The next run of the card re-syncs before its turn (wherever the first run parked it: back
  // to To do, then into In progress again, which starts a run).
  await rpcMove(e.page, c.id, "todo", 0, true);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => {
      const runs = await runsOf(e, c.id);
      return runs.length >= 2 && (runs[0] ?? "").endsWith(":completed");
    }, { timeout: PIPELINE_TURN_MS * 3, ...POLL })
    .toBe(true);
  expect(readlinkSync(join(nm, "@lezer", "highlight"))).toBe(highlight);
  expect(readlinkSync(join(nm, "@codemirror", "view"))).toBe(view);
  expect(existsSync(join(nm, "dep"))).toBe(false);
  expect(lstatSync(join(nm, "dep"), { throwIfNoEntry: false })).toBeUndefined();
  await screenshot(e.page, "worktree-modules-a-card-run-mirrors-main-and-repairs-a-broken-link", "synced");
  evidence("worktree-modules-a-card-run-mirrors-main-and-repairs-a-broken-link", {
    mirrored: ["dep", "@lezer/highlight"],
    repaired: "@lezer/highlight",
    added: "@codemirror/view",
    dropped: "dep",
  });
});

// ---------------------------------------------------------------------------------------------
// Harness 2026-12-14: the harness's installs run no lifecycle scripts, so node-pty's prebuilt
// `spawn-helper` (shipped 0644) stayed unexecutable and every terminal of a card that changed its
// dependencies was refused. The harness now gives it the exec bit itself, also on a run whose
// install stamp is already current (a worktree installed before the fix is never re-installed).
//
// How this can fail (written before the test):
// - a current 'install' stamp returns before the helper is looked at: it stays 0644;
// - the fix widens read access (only the exec bits may be added);
// - a helper reached through a link out of the worktree is changed.
// ---------------------------------------------------------------------------------------------

/** The install stamp's key: the dependency inputs' hash, as worktree-modules.ts computes it (root-only project). */
function installKey(wt: string): string {
  const read = (rel: string) => (existsSync(join(wt, rel)) ? readFileSync(join(wt, rel)) : null);
  const keys = ["name", "dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "peerDependenciesMeta",
    "dependenciesMeta", "bundledDependencies", "bundleDependencies", "overrides", "resolutions", "pnpm", "packageManager", "workspaces"];
  const pkg = JSON.parse(readFileSync(join(wt, "package.json"), "utf8")) as Record<string, unknown>;
  const pkgBytes = Buffer.from(JSON.stringify(keys.map((k) => [k, pkg[k] ?? null])));
  const parts: Array<string | Buffer | null> = [];
  for (const rel of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc", ".pnpmfile.cjs"]) parts.push(rel, read(rel));
  parts.push("package.json", pkgBytes);
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(part === null ? "\u0001none" : part);
    hash.update("\u0000");
  }
  return hash.digest("hex");
}

test("worktree-modules-a-current-install-stamp-still-makes-spawn-helper-executable", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  let e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await closeP13(tr, e);
  const repo = makePnpmCheckout(e);
  addMainPackage(repo, "dep");
  e = await relaunchP13(tr, e);

  const c = await rpcCard(e.page, e.projectId, "echo-options modules helper");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:completed");
  const wt = realpathSync(worktreeOf(e.dataDir, c.id)!);

  // Between runs: the card has its own dependencies (its lockfile moved), installed by the harness
  // before the helper fix: a current 'install' stamp, node-pty's helpers left without exec bits.
  writeFileSync(join(wt, "pnpm-lock.yaml"), `${LOCKFILE}# card pty\n`);
  git(wt, "add", "pnpm-lock.yaml");
  git(wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "card lockfile");
  const nm = join(wt, "node_modules");
  rmSync(nm, { recursive: true, force: true });
  const pkg = join(nm, ".pnpm", "node-pty@1.1.0", "node_modules", "node-pty");
  const helper = join(pkg, "prebuilds", "darwin-arm64", "spawn-helper");
  const ownerOnly = join(pkg, "prebuilds", "darwin-x64", "spawn-helper");
  const notAHelper = join(pkg, "prebuilds", "linux-x64", "pty.node");
  const outside = join(e.dataDir, "outside-spawn-helper");
  for (const [path, mode] of [[helper, 0o644], [ownerOnly, 0o600], [notAHelper, 0o644], [outside, 0o644]] as const) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "#!/bin/sh\n");
    chmodSync(path, mode);
  }
  const linked = join(nm, ".pnpm", "node-pty@9.9.9", "node_modules", "node-pty", "prebuilds", "darwin-arm64", "spawn-helper");
  mkdirSync(dirname(linked), { recursive: true });
  symlinkSync(outside, linked);
  writeFileSync(join(nm, STAMP), `${JSON.stringify({ mode: "install", key: installKey(wt) })}\n`);

  // The next run syncs before its turn: the stamp is current (no install), the helper is fixed.
  await rpcMove(e.page, c.id, "todo", 0, true);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => {
      const runs = await runsOf(e, c.id);
      return runs.length >= 2 && (runs[0] ?? "").endsWith(":completed");
    }, { timeout: PIPELINE_TURN_MS * 3, ...POLL })
    .toBe(true);
  expect(statSync(helper).mode & 0o777).toBe(0o755);
  // Only exec bits added: an owner-only helper never becomes readable by others.
  expect(statSync(ownerOnly).mode & 0o777).toBe(0o711);
  expect(statSync(notAHelper).mode & 0o777).toBe(0o644);
  expect(statSync(outside).mode & 0o777).toBe(0o644);
  // Not re-installed: the stamp is the one written above, and the mirror never came back.
  expect(JSON.parse(readFileSync(join(nm, STAMP), "utf8")).mode).toBe("install");
  expect(existsSync(join(nm, "dep"))).toBe(false);
  await screenshot(e.page, "worktree-modules-a-current-install-stamp-still-makes-spawn-helper-executable", "helper-fixed");
  evidence("worktree-modules-a-current-install-stamp-still-makes-spawn-helper-executable", {
    cardId: c.id,
    runs: await runsOf(e, c.id),
    helper: "0644 -> 0755",
    ownerOnly: "0600 -> 0711",
    outsideLink: "untouched (0644)",
  });
});

// ---------------------------------------------------------------------------------------------
// Harness 2026-12-14: a mirror had no `.pnpm-workspace-state-v1.json`, so pnpm's
// verify-deps-before-run made every `pnpm exec` in a card worktree reinstall into main's
// read-only store; and a review run never synced at all. Now every sync (a review's included)
// writes the worktree its own state file (main's projects moved to the worktree), never through
// a link the sandboxed agent planted there.
//
// How this can fail (written before the test):
// - the worktree has no state file, or a link to main's (whose projects are main's paths);
// - the projects still name main's checkout;
// - a review run leaves a removed or planted state file as it was (it did not sync);
// - the sync writes through a planted link and overwrites main's own state file.
// ---------------------------------------------------------------------------------------------

const PNPM_STATE = ".pnpm-workspace-state-v1.json";

test("worktree-modules-pnpm-state-is-the-worktrees-own-and-a-review-resyncs-it", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  let e = await setupP13(tr, PIPELINE_ENV);
  await closeP13(tr, e);
  // node_modules ignored, as in a real project: the review's diff gates see only the card's change.
  const repo = makePnpmCheckout(e, { ".gitignore": "node_modules/\n" });
  addMainPackage(repo, "dep");
  const mainStatePath = join(repo, "node_modules", PNPM_STATE);
  const mainState = `${JSON.stringify({ lastValidatedTimestamp: 1, projects: { [repo]: { name: "p13-modules" } }, settings: { dev: true } }, null, 2)}\n`;
  writeFileSync(mainStatePath, mainState);
  e = await relaunchP13(tr, e);
  await setBoardSettings(e.page, { autoPipeline: false });

  // An implement run (the pipeline off: the card parks in Review, no review starts).
  const c = await rpcCard(e.page, e.projectId, "pipe-approve modules state");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"]);
  await expect.poll(async () => (await pipelineDetail(e, c.id)).card.column, { timeout: UI_MS }).toBe("review");
  const wt = realpathSync(worktreeOf(e.dataDir, c.id)!);
  const statePath = join(wt, "node_modules", PNPM_STATE);
  expect(lstatSync(statePath).isFile()).toBe(true);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { lastValidatedTimestamp: number; projects: Record<string, unknown>; settings: unknown };
  expect(state.projects).toEqual({ [wt]: { name: "p13-modules" } });
  expect(state.settings).toEqual({ dev: true });
  expect(state.lastValidatedTimestamp).toBeGreaterThan(1);

  // Between runs: the worktree's state file replaced by a link to main's (the stamp stays current).
  rmSync(statePath);
  symlinkSync(mainStatePath, statePath);

  // A review run (the pipeline on, the card moved back into Review) syncs before its turn.
  await setBoardSettings(e.page, { autoPipeline: true });
  await rpcMove(e.page, c.id, "backlog", 0, true);
  await rpcMove(e.page, c.id, "review", 0, true);
  await expect
    .poll(async () => (await runsOf(e, c.id)).some((r) => r.startsWith("review:")), { timeout: PIPELINE_TURN_MS * 3, ...POLL })
    .toBe(true);
  await expect.poll(() => lstatSync(statePath, { throwIfNoEntry: false })?.isFile() ?? false, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe(true);
  // Written in the worktree, not through the link: main's own state file is untouched.
  expect(readFileSync(mainStatePath, "utf8")).toBe(mainState);
  expect((JSON.parse(readFileSync(statePath, "utf8")) as { projects: Record<string, unknown> }).projects).toEqual({ [wt]: { name: "p13-modules" } });
  await screenshot(e.page, "worktree-modules-pnpm-state-is-the-worktrees-own-and-a-review-resyncs-it", "review-synced");
  evidence("worktree-modules-pnpm-state-is-the-worktrees-own-and-a-review-resyncs-it", {
    cardId: c.id,
    runs: await runsOf(e, c.id),
    worktreeState: "own file, projects moved to the worktree",
    plantedLink: "replaced by a file; main's state untouched",
  });
});

// ---------------------------------------------------------------------------------------------
// AFT-566: a merge made by hand on main (no merge queue, so no post-merge install) left main's
// node_modules behind its lockfile; every card's mirror copied that stale install, and agents
// found `@aftermath/agent-muse` missing. A card run now brings main's install up to its lockfile
// before mirroring. The checkout's committed `.pnpmfile.cjs` throws, so main's install is seen
// running: it fails, and the card's run stops with a harness error naming main's install instead
// of starting on a mirror that lacks what main added.
//
// How this can fail (written before the test):
// - the run mirrors main's stale install without installing (the card's turn runs, no error);
// - main's failed install is swallowed: the run starts on an incomplete node_modules;
// - the failure is not the harness's (no `harness-error`, a round spent).
// ---------------------------------------------------------------------------------------------

test("worktree-modules-a-hand-merge-behind-mains-install-is-installed-before-a-card-run", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  let e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  const c = await rpcCard(e.page, e.projectId, "echo-options modules hand merge", { column: "backlog" });
  await closeP13(tr, e);
  const repo = makePnpmCheckout(e, { ".pnpmfile.cjs": 'throw new Error("P13 main install ran");\n' });
  addMainPackage(repo, "dep");
  // The hand merge: main's lockfile moves on in a commit, its node_modules is never re-installed.
  writeFileSync(join(repo, "pnpm-lock.yaml"), `${LOCKFILE}# hand-merged package\n`);
  git(repo, "add", "pnpm-lock.yaml");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "hand merge");
  const installedBefore = readFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), "utf8");
  expect(installedBefore).toBe(LOCKFILE);
  e = await relaunchP13(tr, e);

  // The card's dependencies are main's (no change against its base): the run would mirror main.
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect
    .poll(async () => (await runsOf(e, c.id)).includes("first:failed"), { timeout: PIPELINE_TURN_MS * 2, ...POLL })
    .toBe(true);
  // A harness failure may be tried once more; no run ever reaches its turn.
  expect(await runsOf(e, c.id)).not.toContain("first:completed");
  await expect
    .poll(async () => {
      const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as {
        cards: Array<{ title: string; badge: string | null; attentionNote?: string | null }>;
      };
      const found = snap.cards.find((x) => x.title === "echo-options modules hand merge");
      return found === undefined ? null : `${found.badge}|${found.attentionNote ?? ""}`;
    }, { timeout: UI_MS, ...POLL })
    .toMatch(/^harness-error\|.*main checkout.s dependency install failed/);
  // The run never reached a mirror: no stamp was written from main's stale install.
  const wt = worktreeOf(e.dataDir, c.id);
  expect(wt).not.toBeNull();
  expect(existsSync(join(wt!, "node_modules", STAMP))).toBe(false);
  await screenshot(e.page, "worktree-modules-a-hand-merge-behind-mains-install-is-installed-before-a-card-run", "main-install-failed");
  evidence("worktree-modules-a-hand-merge-behind-mains-install-is-installed-before-a-card-run", {
    cardId: c.id,
    runs: await runsOf(e, c.id),
    mainInstall: "ran before the mirror (failed on the pnpmfile)",
    badge: "harness-error",
  });
});

// ---------------------------------------------------------------------------------------------
// AFT-600: BRO-16 could not `pnpm add -Dw e2e` in its worktree: pnpm wrote through the mirror's
// links into main's store (ERR_PNPM_ENOENT). Mid-run, the card's agent now edits package.json and
// calls `board_install_dependencies`: the harness installs for the worktree outside the sandbox
// (real pnpm here, a `link:` dependency so no registry is needed) and updates its lockfile.
//
// How this can fail (written before the test):
// - a call with no dependency change throws away the mirror (or installs);
// - the tool is missing from the card's turn, or asks the owner (the turn hangs);
// - the install runs over the mirror (pnpm writes through main's links) or not at all: the card's
//   code cannot require the new package;
// - the lockfile stays frozen at main's (the install fails) or main's checkout gets the package.
// ---------------------------------------------------------------------------------------------

const DEPS_TOOL = "mcp__aftermath-board__board_install_dependencies";

test("worktree-modules-a-card-installs-a-dependency-it-adds-mid-run", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  let e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await closeP13(tr, e);
  const repo = makePnpmCheckout(e, { ".gitignore": "node_modules/\n" });
  const dep = addMainPackage(repo, "dep");
  e = await relaunchP13(tr, e);

  // deps-install.json: the tool with no change, then package.json gains `e2e-dep`, then the tool again.
  const c = await rpcCard(e.page, e.projectId, "deps-install add a dependency");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id, PIPELINE_TURN_MS * 2);
  await waitTurnEnd(e.dataDir, threadId, undefined, PIPELINE_TURN_MS * 4);
  const events = storedEvents(e.dataDir, threadId);
  const answers = events
    .filter((ev) => ev.type === "tool-call" && ev.body.name === DEPS_TOOL)
    .map((call) => events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call.body.toolCallId));
  expect(answers, "the card's turn called board_install_dependencies twice, and both answered").toHaveLength(2);
  const [before, after] = answers.map((r) => {
    expect(r, "board_install_dependencies answered").toBeDefined();
    return { isError: r!.body.isError === true, output: String(r!.body.output) };
  });

  // No dependency change yet: the mirror stays, nothing installed.
  expect(before!.isError, before!.output).toBe(false);
  expect(["mirrored", "current"]).toContain((JSON.parse(before!.output) as { result: string }).result);
  // After the package.json edit: the card's own install.
  expect(after!.isError, after!.output).toBe(false);
  const installed = JSON.parse(after!.output) as { result: string; note: string };
  expect(installed.result).toBe("installed");
  expect(installed.note).toContain("pnpm-lock.yaml");

  const wt = realpathSync(worktreeOf(e.dataDir, c.id)!);
  const nm = join(wt, "node_modules");
  // A real install of the worktree's own: no link to main's `dep` left, the stamp says so.
  expect(lstatSync(nm).isSymbolicLink()).toBe(false);
  expect(existsSync(join(nm, "dep"))).toBe(false);
  expect(JSON.parse(readFileSync(join(nm, STAMP), "utf8")).mode).toBe("install");
  // The lockfile follows package.json, and the card's code resolves the new package.
  expect(readFileSync(join(wt, "pnpm-lock.yaml"), "utf8")).toContain("e2e-dep");
  expect(execFileSync(process.execPath, ["-e", 'process.stdout.write(require("e2e-dep"))'], { cwd: wt, encoding: "utf8" })).toBe(
    "e2e-dep works",
  );
  // Main's checkout is untouched until the card merges (its post-merge install: the test below).
  expect(existsSync(join(repo, "node_modules", "e2e-dep"))).toBe(false);
  expect(readFileSync(join(repo, "pnpm-lock.yaml"), "utf8")).toBe(LOCKFILE);
  expect(realpathSync(join(repo, "node_modules", "dep"))).toBe(dep);
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:completed");
  await screenshot(e.page, "worktree-modules-a-card-installs-a-dependency-it-adds-mid-run", "installed");
  evidence("worktree-modules-a-card-installs-a-dependency-it-adds-mid-run", {
    cardId: c.id,
    before: JSON.parse(before!.output) as unknown,
    after: installed.result,
    resolves: "e2e-dep",
  });
});

// ---------------------------------------------------------------------------------------------
// AFT-600 review: the harness's install runs outside the sandbox, so a local spec leading out of
// the worktree (`file:/etc`, `file:~/.ssh`) would copy what the sandbox denies the agent into its
// node_modules. The tool refuses it before pnpm runs, saying which spec, and the mirror stays.
//
// How this can fail (written before the test):
// - pnpm runs and copies the outside folder into the worktree;
// - the refusal is silent (the agent cannot tell what to change) or not an error;
// - the mirror is torn down for an install that never happens.
// ---------------------------------------------------------------------------------------------

test("worktree-modules-a-dependency-from-outside-the-worktree-is-refused", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  let e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  await closeP13(tr, e);
  const repo = makePnpmCheckout(e, { ".gitignore": "node_modules/\n" });
  const dep = addMainPackage(repo, "dep");
  e = await relaunchP13(tr, e);

  // deps-escape.json: package.json gains `"leak": "file:/etc"`, then the tool.
  const c = await rpcCard(e.page, e.projectId, "deps-escape a dependency from outside");
  await rpcMove(e.page, c.id, "in_progress", 0);
  const threadId = await threadOfCard(e, c.id, PIPELINE_TURN_MS * 2);
  await waitTurnEnd(e.dataDir, threadId, undefined, PIPELINE_TURN_MS * 4);
  const events = storedEvents(e.dataDir, threadId);
  const call = events.find((ev) => ev.type === "tool-call" && ev.body.name === DEPS_TOOL);
  expect(call, "the card's turn called board_install_dependencies").toBeDefined();
  const result = events.find((ev) => ev.type === "tool-result" && ev.body.toolCallId === call!.body.toolCallId);
  expect(result, "board_install_dependencies answered").toBeDefined();

  // Refused as an error that names the spec and why.
  expect(result!.body.isError).toBe(true);
  const answer = JSON.parse(String(result!.body.output)) as { result: string; note: string };
  expect(answer.result).toBe("failed");
  expect(answer.note).toContain('"file:/etc"');
  expect(answer.note).toContain("outside the card's worktree");

  // Nothing installed: the mirror of main stays, and no copy of the outside folder appeared.
  const wt = realpathSync(worktreeOf(e.dataDir, c.id)!);
  const nm = join(wt, "node_modules");
  expect(JSON.parse(readFileSync(join(nm, STAMP), "utf8")).mode).toBe("mirror");
  expect(readlinkSync(join(nm, "dep"))).toBe(dep);
  expect(lstatSync(join(nm, "leak"), { throwIfNoEntry: false })).toBeUndefined();
  await screenshot(e.page, "worktree-modules-a-dependency-from-outside-the-worktree-is-refused", "refused");
  evidence("worktree-modules-a-dependency-from-outside-the-worktree-is-refused", {
    cardId: c.id,
    answer: answer.result,
    note: answer.note,
  });
});

// ---------------------------------------------------------------------------------------------
// Main stays installed: after a merge that changes the lockfile, the queue runs the owner's
// `pnpm install --frozen-lockfile --prefer-offline` in the checkout. The checkout's committed
// `.pnpmfile.cjs` throws: the merge worktree's install ignores pnpmfiles (and passes), main's own
// install loads it and fails, so the step is seen running, and its failure is the harness's:
// a harness error on the merged card, which still lands in Done.
// ---------------------------------------------------------------------------------------------

/** The app closed: a card worktree with `files` committed, the card in Merge queued by the owner. */
function seedQueuedCard(e: P13Env, cardId: string, slug: string, files: Record<string, string>): void {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = git(repo, "rev-parse", "HEAD");
  const branch = `aftermath/${slug}`;
  // AFT-584: where the app makes it, outside the repo (beside the data dir).
  const worktree = worktreePathFor(e.dataDir, repo, slug);
  mkdirSync(dirname(worktree), { recursive: true });
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, base);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(worktree, name)), { recursive: true });
    writeFileSync(join(worktree, name), content);
    git(worktree, "add", name);
  }
  git(worktree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", `card ${slug}`);
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO worktrees (id, project_id, card_id, thread_id, path, branch, base_ref, base_sha, base_dirty, state, created_at, removed_at, origin)
       VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 0, 'active', ?, NULL, 'card')`,
    ).run(`wt-${slug}`, e.projectId, cardId, worktree, branch, `refs/heads/${target}`, base, new Date().toISOString());
    db.prepare(
      `UPDATE cards SET column_id = 'merge', merge_state = 'queued', merge_reason = NULL, merge_queued_at = ?,
         merge_queued_by = 'owner' WHERE id = ?`,
    ).run(Date.now(), cardId);
    db.prepare(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(`merge.checks.${e.projectId}`, JSON.stringify([]));
  } finally {
    db.close();
  }
}

test("worktree-modules-a-merge-that-changes-the-lockfile-reinstalls-main", async () => {
  test.setTimeout(180_000);
  let e = await setupP13(tr, { AFTERMATH_TEST_MERGE_QUEUE: "on" });
  const c = await rpcCard(e.page, e.projectId, "modules main install card", { column: "backlog" });
  await closeP13(tr, e);
  makePnpmCheckout(e, { ".pnpmfile.cjs": 'throw new Error("P13 main install ran");\n' });
  // The card's lockfile moves on (an edit pnpm reads the same): main's install is then behind it.
  seedQueuedCard(e, c.id, "modules-main-install", { "src/feature.ts": "export const feature = 1;\n", "pnpm-lock.yaml": `${LOCKFILE}# card\n` });
  e = await relaunchP13(tr, e);

  // Merged into Done, then main's install ran and failed: a harness error on the merged card.
  await expect(column(e.page, "done").getByText("modules main install card")).toBeVisible({ timeout: 120_000 });
  const repo = realpathSync(e.repo);
  expect(readFileSync(join(repo, "pnpm-lock.yaml"), "utf8")).toBe(`${LOCKFILE}# card\n`);
  await expect
    .poll(async () => {
      const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as {
        cards: Array<{ title: string; badge: string | null; attentionNote?: string | null }>;
      };
      const found = snap.cards.find((x) => x.title === "modules main install card");
      return found === undefined ? null : `${found.badge}|${found.attentionNote ?? ""}`;
    }, { timeout: 60_000, ...POLL })
    .toMatch(/^harness-error\|.*dependency install failed after the merge/);
  await screenshot(e.page, "worktree-modules-a-merge-that-changes-the-lockfile-reinstalls-main", "main-install-failed");
  evidence("worktree-modules-a-merge-that-changes-the-lockfile-reinstalls-main", {
    column: "done",
    badge: "harness-error",
    mainInstall: "ran (failed on the pnpmfile)",
  });
  // The harness's failure is visible on the board's card, not silent.
  await expect(column(e.page, "done").getByText("modules main install card")).toBeVisible({ timeout: UI_MS });
});
