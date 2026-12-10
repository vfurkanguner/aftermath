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
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, column, git, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, runsOf } from "./helpers/pipeline";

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
  const worktree = join(repo, ".aftermath", "worktrees", slug);
  mkdirSync(join(repo, ".aftermath", "worktrees"), { recursive: true });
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
