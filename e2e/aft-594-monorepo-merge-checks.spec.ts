// AFT-594 (bug): on a pnpm/turbo monorepo the merge check ran the whole monorepo suite (`pnpm exec
// turbo run test`, `pnpm -r test`), which main itself could not pass: a DB-backed backend with no
// `.env` and no Postgres in the merge tree failed, and every card was held "main is red" for hours.
// Now a whole-suite command runs the card's affected packages only; a project's committed
// `aftermath.merge.json` declares what a package needs (`requires: env:<file>, tcp:[host:]port`, or
// `skip`), the gitignored files coming from the project's Worktree files (AFT-596); a package whose needs are not met is
// skipped for the environment (a note on the card), never run, never "main is red"; and a hold
// note says whether main is red because of its code or because of the environment.
//
// How this can fail (written from the code):
// - `pnpm -r test` still runs every package: the infra-bound package fails on the merged tree and on
//   main, and the card is held "main is red" instead of merging;
// - the infra-bound package is dropped silently (no "environment" note on the card);
// - the declared gitignored `.env` is not copied into the merge tree, so the package that needs it
//   is skipped (or fails) although the checkout has it;
// - a check that fails on main because a local service refuses connections is worded as main's code
//   being red, with no hint at the environment.
//
// The card's worktree and commit are seeded while the app is closed (no agent run), the card queued
// by the owner, the queue's worker on (`AFTERMATH_TEST_MERGE_QUEUE=on`).
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, column, drawerTab, git, rpcCard, rpcMove } from "./helpers/board";
import { closeP13, disposeP13, newP13Tracker, type P13Env, p13, relaunchP13, setupP13, UI_MS } from "./helpers/phase13";
import { rawRpc } from "./helpers/observe";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, pipelineDetail, waitRuns } from "./helpers/pipeline";
import { worktreePathFor, worktreeRows } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 60_000;
const QUEUE_ON = { AFTERMATH_TEST_MERGE_QUEUE: "on" };
const LOCKFILE = "lockfileVersion: '9.0'\n\nimporters:\n\n  .: {}\n";

type MergeView = { state: string; reason: string | null };

async function mergeOf(page: P13Env["page"], projectId: string, title: string): Promise<MergeView | null> {
  const board = await boardSnapshot(page, projectId);
  const found = board.cards.find((c) => c.title === title) as unknown as { merge: MergeView | null } | undefined;
  return found?.merge ?? null;
}

/** The card's activity lines, oldest first (read-only; the app may be running). */
function activityOf(dataDir: string, cardId: string): string[] {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT text FROM card_activity WHERE card_id = ? ORDER BY rowid").all(cardId) as { text: string }[];
    return rows.map((r) => r.text);
  } finally {
    db.close();
  }
}

const mergeDirOf = (e: P13Env) => join(realpathSync(e.repo), ".aftermath", "merge", e.projectId);

/** Commits `files` on the checkout's branch (the app closed). */
function commitOnMain(e: P13Env, files: Record<string, string>, message: string): string {
  const repo = realpathSync(e.repo);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, name)), { recursive: true });
    writeFileSync(join(repo, name), content);
    git(repo, "add", name);
  }
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/**
 * The app closed: the card's worktree on `aftermath/<slug>` from the checkout's HEAD with `files`
 * committed, its row, the card in Merge queued by the owner, and the project's merge checks.
 */
function seedQueuedCard(e: P13Env, cardId: string, slug: string, files: Record<string, string>, checks: ReadonlyArray<string>) {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = git(repo, "rev-parse", "HEAD");
  const branch = `aftermath/${slug}`;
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
    db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
      `merge.checks.${e.projectId}`,
      JSON.stringify(checks),
    );
  } finally {
    db.close();
  }
  return { base };
}

/**
 * The app closed: a committed pnpm workspace (no turbo, no vp) on main:
 * - `packages/api`: its test needs its gitignored `.env` (it records what it read, in its folder);
 * - `packages/db`: its test needs a database on 127.0.0.1:1 (nothing listens there) and fails the
 *   way a DB-backed backend does without one;
 * - `aftermath.merge.json`: `packages/api` requires its `.env`; `packages/db` requires the
 *   database port.
 * The `.env` is written in the checkout only (gitignored), as an owner keeps it; the project's
 * Worktree files (AFT-596, `useWorktreeFiles`) bring it into the merge tree.
 */
function makeMonorepo(e: P13Env): void {
  const repo = realpathSync(e.repo);
  commitOnMain(
    e,
    {
      ".gitignore": ".env\nnode_modules/\n",
      "package.json": '{"name":"p594-ws","version":"1.0.0","private":true}\n',
      "pnpm-lock.yaml": LOCKFILE,
      "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n",
      // A tracked file the project also lists among its Worktree files (the review case).
      "config.json": '{"from":"main"}\n',
      "packages/api/package.json": '{"name":"@p594/api","version":"1.0.0","scripts":{"test":"node test.js"}}\n',
      "packages/api/test.js":
        "const fs = require('fs');\n" +
        "if (!fs.existsSync('.env')) { console.error('Error: ENOENT: no such file or directory, open .env'); process.exit(1); }\n" +
        "fs.writeFileSync('ran-by-merge-check.txt', 'read ' + fs.readFileSync('.env', 'utf8').trim());\n",
      "packages/db/package.json": '{"name":"@p594/db","version":"1.0.0","scripts":{"test":"node test.js"}}\n',
      "packages/db/test.js":
        "require('fs').writeFileSync('ran-by-merge-check.txt', 'ran');\n" +
        "console.error('Error: connect ECONNREFUSED 127.0.0.1:1');\nprocess.exit(1);\n",
      "aftermath.merge.json": `${JSON.stringify(
        {
          packages: {
            "packages/api": { requires: ["env:packages/api/.env"] },
            "packages/db": { requires: ["tcp:127.0.0.1:1"] },
          },
        },
        null,
        2,
      )}\n`,
    },
    "pnpm workspace with an infra-bound package",
  );
  writeFileSync(join(repo, "packages", "api", ".env"), "API_KEY=from-checkout\n");
  mkdirSync(join(repo, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(repo, "node_modules", ".pnpm", "lock.yaml"), LOCKFILE);
}

/** The app running: the project's Worktree files (AFT-596) name the gitignored `.env` the merge tree gets (and `more`). */
async function useWorktreeFiles(e: P13Env, more: ReadonlyArray<string> = []): Promise<void> {
  const worktreeFiles = ["packages/api/.env", ...more].join("\n");
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, worktreeFiles });
  if (!exit.ok) throw new Error(`SetTestSettings failed: ${exit.tag}`);
}

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

test("monorepo-whole-suite-check-runs-affected-packages-and-skips-the-infra-bound-one-then-merges", async () => {
  test.setTimeout(180_000);
  const title = "monorepo affected merge card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await useWorktreeFiles(e);
  await closeP13(tr, e);
  makeMonorepo(e);
  // The owner's whole-suite command; the card touches both packages.
  seedQueuedCard(
    e,
    c.id,
    "aft594-affected",
    { "packages/api/src/feature.js": "module.exports = 2;\n", "packages/db/src/client.js": "module.exports = 3;\n" },
    ["pnpm -r test"],
  );
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);

  // Merged: never held "main is red", never sent back.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  expect(readFileSync(join(repo, "packages/db/src/client.js"), "utf8")).toBe("module.exports = 3;\n");
  // packages/api's own test ran in the merge tree, with the `.env` copied from the checkout.
  expect(readFileSync(join(mergeDirOf(e), "packages", "api", "ran-by-merge-check.txt"), "utf8")).toBe("read API_KEY=from-checkout");

  // What the owner sees: the card in Done, its activity saying packages/db was skipped for the
  // environment (what is missing named), and the merge.
  const skipped =
    "Merge check skipped: unit tests: packages/db (affected only; configured: pnpm -r test) (environment: nothing listening on 127.0.0.1:1)";
  expect(activityOf(e.dataDir, c.id)).toContain(skipped);
  expect(activityOf(e.dataDir, c.id).some((line) => line.startsWith("Merge held: main is red"))).toBe(false);
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merge check skipped: / })).toHaveText([skipped], {
    timeout: UI_MS,
  });
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merged$/ })).toHaveCount(1);
  await screenshot(e.page, "monorepo-whole-suite-check-runs-affected-packages-and-skips-the-infra-bound-one-then-merges", "activity");
  evidence("monorepo-whole-suite-check-runs-affected-packages-and-skips-the-infra-bound-one-then-merges", {
    state: "merged",
    ran: "packages/api (with its copied .env)",
    skipped: "packages/db (environment)",
  });
});

// Review (AFT-594): a change that also touches a file outside the packages (here a root script; a
// lockfile bump or turbo.json alike) runs the configured whole suite. It ran the infra-bound package
// too, failing on the merged tree and on main, and the card was held "main is red" again. The whole
// suite now leaves the declared package out (`pnpm --filter '!./packages/db' -r test`), noted.
test("monorepo-whole-suite-for-a-root-change-leaves-the-infra-bound-package-out-then-merges", async () => {
  test.setTimeout(180_000);
  const title = "monorepo whole suite merge card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  // Review: `config.json` is tracked yet listed among the Worktree files; the card changes it.
  await useWorktreeFiles(e, ["config.json"]);
  await closeP13(tr, e);
  makeMonorepo(e);
  seedQueuedCard(
    e,
    c.id,
    "aft594-whole-suite",
    {
      "scripts/release.js": "module.exports = 'release';\n",
      "packages/api/src/feature.js": "module.exports = 2;\n",
      "config.json": '{"from":"card"}\n',
    },
    ["pnpm -r test"],
  );
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);

  // Merged: never held "main is red", never sent back.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("merged");
  expect(readFileSync(join(repo, "scripts/release.js"), "utf8")).toBe("module.exports = 'release';\n");
  // The whole suite ran packages/api (with its copied .env) and never packages/db.
  expect(readFileSync(join(mergeDirOf(e), "packages", "api", "ran-by-merge-check.txt"), "utf8")).toBe("read API_KEY=from-checkout");
  expect(existsSync(join(mergeDirOf(e), "packages", "db", "ran-by-merge-check.txt"))).toBe(false);
  // The checks ran on the card's commit: its tracked config.json, never the checkout's copy over it.
  expect(readFileSync(join(mergeDirOf(e), "config.json"), "utf8")).toBe('{"from":"card"}\n');
  expect(readFileSync(join(repo, "config.json"), "utf8")).toBe('{"from":"card"}\n');

  // What the owner sees: the card in Done, its activity naming the package left out and why.
  const skipped =
    "Merge check skipped: unit tests: packages/db (whole suite; configured: pnpm -r test) (environment: nothing listening on 127.0.0.1:1)";
  expect(activityOf(e.dataDir, c.id)).toContain(skipped);
  expect(activityOf(e.dataDir, c.id).some((line) => line.startsWith("Merge held: main is red"))).toBe(false);
  await expect(column(e.page, "done").getByText(title)).toBeVisible({ timeout: UI_MS });
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merge check skipped: / })).toHaveText([skipped], {
    timeout: UI_MS,
  });
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: /^Merged$/ })).toHaveCount(1);
  await screenshot(e.page, "monorepo-whole-suite-for-a-root-change-leaves-the-infra-bound-package-out-then-merges", "activity");
  evidence("monorepo-whole-suite-for-a-root-change-leaves-the-infra-bound-package-out-then-merges", {
    state: "merged",
    ran: "pnpm --filter '!./packages/db' -r test",
    skipped: "packages/db (environment)",
  });
});

test("red-main-hold-says-the-environment-not-code-when-a-local-service-refuses", async () => {
  test.setTimeout(180_000);
  const title = "monorepo environment hold card";
  let e = await setupP13(tr, QUEUE_ON);
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // Main's check fails the way a test suite does with no database: on the merged tree and on main.
  const check = "sh check.sh";
  commitOnMain(e, { "check.sh": "echo 'Error: connect ECONNREFUSED 127.0.0.1:5437'\nexit 1\n" }, "check needing a database");
  const s = seedQueuedCard(e, c.id, "aft594-env-hold", { "src/feature.ts": "export const feature = 1;\n" }, [check]);
  e = await relaunchP13(tr, e);
  const repo = realpathSync(e.repo);

  // Held in Merge (waiting, no round spent), the note saying the environment, not the code.
  await expect
    .poll(async () => (await mergeOf(e.page, e.projectId, title))?.state ?? null, { timeout: MERGE_MS, ...POLL })
    .toBe("waiting");
  const held = (await mergeOf(e.page, e.projectId, title))!;
  const why = `${check} fails on main too: the merge tree's environment, not code (Error: connect ECONNREFUSED 127.0.0.1:5437); declare the package's requirements in aftermath.merge.json`;
  expect(held.reason?.startsWith(`Main is red at ${s.base.slice(0, 12)} (${why}): waiting for main to go green`)).toBe(true);
  expect(held.reason).not.toContain("main's code is red");
  expect(git(repo, "rev-parse", "HEAD")).toBe(s.base);
  await expect(column(e.page, "merge").getByText(title)).toBeVisible({ timeout: UI_MS });
  await expect(column(e.page, "in_progress").getByText(title)).toHaveCount(0);
  await expect(card(e.page, title).getByTestId("card-merge-badge")).toContainText("Main is red", { timeout: UI_MS });
  expect(activityOf(e.dataDir, c.id).some((line) => line.startsWith(`Merge held: main is red (${why}) → waits, no round spent`))).toBe(true);

  // The owner reads it on the card's activity.
  await card(e.page, title).getByTestId("board-card-handle").click();
  const drawer = e.page.getByTestId("card-drawer");
  await expect(drawer).toBeVisible({ timeout: UI_MS });
  await drawerTab(e.page, "activity");
  await expect(drawer.getByTestId("drawer-activity-line").filter({ hasText: "the merge tree's environment, not code" })).toHaveCount(1, {
    timeout: UI_MS,
  });
  await screenshot(e.page, "red-main-hold-says-the-environment-not-code-when-a-local-service-refuses", "held");
  evidence("red-main-hold-says-the-environment-not-code-when-a-local-service-refuses", { state: "waiting", reason: held.reason });
});

// Review (AFT-594): aftermath.merge.json decides which packages' tests the merge check never runs, so
// a card that changes it could switch tests off for every later card. It is a rule file now, like
// .aftermath-risk.json: the card stops in Review with `rule-file`, naming it, and the owner's own
// move to Done waits for the go-ahead. (Pipeline off, the pipeline fixtures: `pipe-approve` writes
// card.txt; the card then commits the file in its worktree, as an agent would.)
test("a-card-that-changes-aftermath-merge-json-stops-for-the-owner", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 8);
  const title = "pipe-approve merge environment";
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitRuns(e, c.id, ["first:completed"], PIPELINE_TURN_MS * 4);
  await expect
    .poll(async () => {
      const d = await pipelineDetail(e, c.id);
      return [d.card.column, d.card.badge];
    }, { timeout: UI_MS, ...POLL })
    .toEqual(["review", null]);

  // The card switches a package's tests off.
  const tree = worktreeRows(e.dataDir).find((r) => r.cardId === c.id && r.state === "active")?.path;
  if (tree === undefined) throw new Error("no active worktree for the card");
  writeFileSync(join(tree, "aftermath.merge.json"), `${JSON.stringify({ packages: { "packages/server": { skip: "flaky" } } })}\n`);
  git(tree, "add", "aftermath.merge.json");
  git(tree, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "card: skip the server's tests");

  // Out to Backlog and back into Review: the pipeline-off review entry runs the gates again.
  await rpcMove(e.page, c.id, "backlog", 0);
  await rpcMove(e.page, c.id, "review", 0);
  const d = await pipelineDetail(e, c.id);
  expect([d.card.column, d.card.badge]).toEqual(["review", "rule-file"]);
  expect(d.lastError).toBe("The card changes rule files, which only the owner may let through: aftermath.merge.json.");
  await expect(card(e.page, title)).toHaveAttribute("data-badge", "rule-file", { timeout: UI_MS });

  // The owner's own move to Done is held for the go-ahead.
  const moved = await rawRpc(e.page, "MoveCard", { cardId: c.id, toColumn: "done", toIndex: 0 });
  expect(moved.ok).toBe(false);
  expect((await pipelineDetail(e, c.id)).card.column).toBe("review");
  await screenshot(e.page, "a-card-that-changes-aftermath-merge-json-stops-for-the-owner", "held");
  evidence("a-card-that-changes-aftermath-merge-json-stops-for-the-owner", { cardId: c.id, badge: "rule-file" });
});
