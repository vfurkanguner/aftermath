// AFT-610: a project's secrets never enter an agent's env (where `printenv` puts them in the
// transcript); the harness's own runs get them: the Test stage's suite and the merge checks. Plain
// vars still reach both. Vars stored before the split that look like secrets are moved to the
// secrets at boot. (The card agent's own env is probed in phase-9-cli's
// `cli-card-env-project-secrets-absent`, with the real CLI.)
//
// How this can fail (written before the test):
// - the Test stage's suite runs without the project's secrets (a suite that needs its API key fails);
// - a merge check runs without them;
// - a secret-looking var stored as a plain var stays a var (an agent still reads it);
// - the migration loses the value (the check no longer sees it).
//
// Each command checks the env itself and passes only when the expected values are there, so the
// verdict the board shows (Done, merged) is the proof. Values are fake and never recorded.
import { appendFileSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, git, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import {
  closeP13,
  detailOf,
  disposeP13,
  prompts,
  newP13Tracker,
  p13,
  relaunchP13,
  setupP13,
  setupP13E2e,
  TEST_RUN_MS,
  waitColumn,
  type P13Env,
} from "./helpers/phase13";
import { worktreePathFor } from "./helpers/worktree-chat";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
const MERGE_MS = 60_000;
const MERGE_ENV = { AFTERMATH_TEST_MERGE_QUEUE: "on", AFTERMATH_TEST_GIT_SYNC_INTERVAL_MS: String(60 * 60_000) };

const SECRET_NAME = "AFT610_STRIPE_API_KEY";
const SECRET_VALUE = "sk_test_aft610FakeSecretNotReal0000";
const VAR_NAME = "AFT610_LOG_LEVEL";
const VAR_VALUE = "debug";
/** A shell test that holds only when the var and the secret both reached the command's env. */
const ENV_HOLDS = `[ "$${SECRET_NAME}" = "${SECRET_VALUE}" ] && [ "$${VAR_NAME}" = "${VAR_VALUE}" ]`;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

type EnvironmentView = { vars: Record<string, string>; secrets: Array<{ name: string }> };

const setEnvironment = async (e: P13Env, change: { vars?: Record<string, string>; secrets?: Record<string, string | null> }): Promise<EnvironmentView> => {
  const exit = await rawRpc(e.page, "SetEnvironment", { projectId: e.projectId, ...change });
  expect(exit.ok, `SetEnvironment ${JSON.stringify(exit).slice(0, 300)}`).toBe(true);
  return (exit as unknown as { value: EnvironmentView }).value;
};

const getEnvironment = async (e: P13Env): Promise<EnvironmentView> => {
  const exit = await rawRpc(e.page, "GetEnvironment", { projectId: e.projectId });
  expect(exit.ok, `GetEnvironment ${JSON.stringify(exit).slice(0, 300)}`).toBe(true);
  return (exit as unknown as { value: EnvironmentView }).value;
};

test("aft-610-test-stage-suite-gets-project-secrets", async () => {
  test.setTimeout(TEST_RUN_MS * 2);
  const e = await setupP13E2e(tr);
  const env = await setEnvironment(e, { vars: { [VAR_NAME]: VAR_VALUE }, secrets: { [SECRET_NAME]: SECRET_VALUE } });
  expect(env.secrets.map((s) => s.name)).toEqual([SECRET_NAME]);
  expect(JSON.stringify(env)).not.toContain(SECRET_VALUE);
  // The suite passes only when the secret and the var are in its env; without them it exits 1.
  const settings = await rawRpc(e.page, "SetTestSettings", {
    projectId: e.projectId,
    e2eCommand: `${ENV_HOLDS} && node tools/playwright-shaped.mjs no-report`,
    testTurn: "never",
  });
  expect(settings.ok, `SetTestSettings ${JSON.stringify(settings)}`).toBe(true);
  const title = "suite reads the project secret";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);
  await waitColumn(e.page, title, "done", TEST_RUN_MS);
  const d = await detailOf(e, c.id);
  expect(d.card.badge).toBeNull();
  expect(d.lastError).toBeNull();
  expect(d.testReport).toMatchObject({ passed: 3, failed: 0 });
  await screenshot(e.page, "aft-610-test-stage-suite-gets-project-secrets", "done");
  evidence("aft-610-test-stage-suite-gets-project-secrets", { column: "done", suiteSawSecret: true, suiteSawVar: true });
});

type MergeView = { state: string; reason: string | null } | null;

async function mergeOf(e: P13Env, title: string): Promise<MergeView> {
  const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as { cards: Array<{ title: string; merge?: MergeView }> };
  return snap.cards.find((c) => c.title === title)?.merge ?? null;
}

/**
 * The app closed: the card in Merge, queued by the owner, with a worktree holding one commit, the
 * project's merge checks, and a project environment stored before AFT-610 (the secret as a var).
 */
/** The once-only secret-var migration's done marker (`environments.secretVarsMigrated`), or null. */
function migratedMarker(e: P13Env): string | null {
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db.prepare("SELECT value FROM settings WHERE key = 'environments.secretVarsMigrated'").get() as { value: string } | undefined;
    return row?.value ?? null;
  } finally {
    db.close();
  }
}

function seedQueuedCard(e: P13Env, cardId: string, slug: string, checks: ReadonlyArray<string>, vars: Record<string, string>): void {
  const repo = realpathSync(e.repo);
  const target = git(repo, "symbolic-ref", "--short", "HEAD");
  const base = git(repo, "rev-parse", "HEAD");
  const branch = `aftermath/${slug}`;
  const worktree = worktreePathFor(e.dataDir, repo, slug);
  mkdirSync(dirname(worktree), { recursive: true });
  appendFileSync(join(repo, ".git", "info", "exclude"), "/.aftermath/\n");
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, base);
  mkdirSync(join(worktree, "src"), { recursive: true });
  writeFileSync(join(worktree, "src", "aft610.ts"), "export const aft610 = 1;\n");
  git(worktree, "add", "src/aft610.ts");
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
    db.prepare(
      `INSERT INTO project_environments (project_id, setup_script, runtimes_json, vars_json, secrets_sealed_json, last_setup_json, updated_at)
       VALUES (?, '', '{}', ?, '{}', NULL, ?)
       ON CONFLICT(project_id) DO UPDATE SET vars_json = excluded.vars_json, secrets_sealed_json = '{}'`,
    ).run(e.projectId, JSON.stringify(vars), Date.now());
    // A data dir from before AFT-610: the first launch above already ran the once-only migration
    // (and marked it done), so its marker goes too, as it never existed then.
    db.prepare("DELETE FROM settings WHERE key = 'environments.secretVarsMigrated'").run();
  } finally {
    db.close();
  }
}

test("aft-610-merge-check-gets-project-secrets-and-old-secret-vars-migrate", async () => {
  test.setTimeout(240_000);
  let e = await setupP13(tr, MERGE_ENV);
  const title = "merge check reads the project secret";
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  // Stored before AFT-610: the API key sits among the plain vars.
  seedQueuedCard(e, c.id, "aft610-merge", [`${ENV_HOLDS} && echo ' Tests  1 passed (1)'`], {
    [VAR_NAME]: VAR_VALUE,
    [SECRET_NAME]: SECRET_VALUE,
  });
  e = await relaunchP13(tr, e);

  // The boot migration ran on this launch (the seed dropped its marker) and marked itself done again.
  expect(migratedMarker(e), "the once-only migration ran on relaunch").not.toBeNull();
  // It sealed the key into the secrets; the plain var stays a var.
  const env = await getEnvironment(e);
  expect(env.vars).toEqual({ [VAR_NAME]: VAR_VALUE });
  expect(env.secrets.map((s) => s.name)).toEqual([SECRET_NAME]);
  expect(JSON.stringify(env)).not.toContain(SECRET_VALUE);

  // The check passes only when the secret (moved, still the same value) and the var reach it.
  await expect.poll(async () => (await mergeOf(e, title))?.state ?? null, { timeout: MERGE_MS, ...POLL }).toBe("merged");
  await waitColumn(e.page, title, "done", MERGE_MS);
  await screenshot(e.page, "aft-610-merge-check-gets-project-secrets-and-old-secret-vars-migrate", "merged");

  // The migration runs once: a secret-looking name the owner now keeps as a var on purpose stays
  // a var across the next restart (it is never sealed behind the owner's back).
  const KEPT = "AFT610_CACHE_KEY";
  await setEnvironment(e, { vars: { [VAR_NAME]: VAR_VALUE, [KEPT]: "v2" } });
  await closeP13(tr, e);
  e = await relaunchP13(tr, e);
  const after = await getEnvironment(e);
  expect(after.vars).toEqual({ [VAR_NAME]: VAR_VALUE, [KEPT]: "v2" });
  expect(after.secrets.map((s) => s.name)).toEqual([SECRET_NAME]);
  evidence("aft-610-merge-check-gets-project-secrets-and-old-secret-vars-migrate", {
    migratedToSecrets: [SECRET_NAME],
    keptAsVars: [VAR_NAME],
    merge: "merged",
    ownerVarKeptAfterRestart: KEPT,
  });
});

test("aft-610-failed-merge-check-output-is-masked-of-project-secrets", async () => {
  // Review of AFT-610: a check that gets the secrets may print one when it fails; its output
  // becomes the card's note and the fix agent's prompt, so the secret's value is masked there.
  test.setTimeout(240_000);
  let e = await setupP13(tr, MERGE_ENV);
  const title = "merge check prints the project secret";
  const c = await rpcCard(e.page, e.projectId, title, { column: "backlog" });
  await closeP13(tr, e);
  const dbUrl = "postgres://app:aft610hunter22@db.internal/app";
  // The card's tree only (main alone passes, so the card's failure is its own, never "main is red").
  seedQueuedCard(
    e,
    c.id,
    "aft610-masked",
    [
      `if [ -f src/aft610.ts ]; then echo "AssertionError: expected the config to read $AFT610_DATABASE_URL"; echo ' Tests  1 failed | 2 passed (3)'; exit 1; fi; echo ' Tests  3 passed (3)'`,
    ],
    { AFT610_DATABASE_URL: dbUrl },
  );
  e = await relaunchP13(tr, e);

  expect(migratedMarker(e), "the once-only migration ran on relaunch").not.toBeNull();
  // A URL with a password is a secret by its look: migrated, so the check got it (and printed it).
  const env = await getEnvironment(e);
  expect(env.secrets.map((s) => s.name)).toEqual(["AFT610_DATABASE_URL"]);

  // The card's own failure: back to In progress, its note naming the failure, never the secret.
  await waitColumn(e.page, title, "in_progress", MERGE_MS);
  const d = await detailOf(e, c.id);
  // Where the note goes: the card's attention (until a fix run takes it), its activity, and the
  // fix run's prompt. Each is read here; the note must be in one of them, masked.
  const db = new DatabaseSync(join(e.dataDir, "aftermath.db"), { readOnly: true });
  let activity = "";
  try {
    const rows = db.prepare("SELECT text FROM card_activity WHERE card_id = ?").all(c.id) as Array<{ text: string }>;
    activity = rows.map((r) => r.text).join("\n");
  } finally {
    db.close();
  }
  const fixPrompts = d.card.threadId === null ? [] : prompts(e, d.card.threadId);
  const seen = [d.lastError ?? "", activity, ...fixPrompts].join("\n");
  expect(JSON.stringify(d)).not.toContain("aft610hunter22");
  expect(seen).not.toContain("aft610hunter22");
  expect(seen).toContain("expected the config to read ••••••");
  await expect(e.page.getByText("aft610hunter22")).toHaveCount(0);
  await screenshot(e.page, "aft-610-failed-merge-check-output-is-masked-of-project-secrets", "sent-back");
  evidence("aft-610-failed-merge-check-output-is-masked-of-project-secrets", { column: "in_progress", secretInNote: false, masked: true });
});
