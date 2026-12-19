// AFT-596, driven through the real app: a project's "Worktree files" (gitignored files every card
// worktree needs) and "Services" (what its tests need running), and board setup suggesting both.
//
// How this can fail (written before the test):
// - a declared gitignored file (.env, a generated icon catalog) is missing from a card's new
//   worktree, or is written into the main checkout instead;
// - a Test run whose Postgres is down fails as a test failure (test-error / tests-failed) or shows
//   nothing, instead of waiting with the service named;
// - the held run never goes on once the service answers;
// - board setup suggests nothing for a project with a docker-compose Postgres and a .env.
//
// Unit coverage (copy rules, links out of the tree, the probe, the suggestions, the engine's hold
// and resume, the merge queue's wait) is in packages/server/src/kanban/worktree-env.test.ts,
// services-hold-engine.test.ts and merge-one.test.ts.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { boardSnapshot, card, rpcCard, rpcMove } from "./helpers/board";
import { rawRpc } from "./helpers/observe";
import { disposeP13, newP13Tracker, type P13Env, p13, setupP13, UI_MS } from "./helpers/phase13";
import { PIPELINE_FIXTURES_DIR, PIPELINE_TURN_MS, runsOf } from "./helpers/pipeline";

const { screenshot, evidence, record, writeReport } = p13;
const tr = newP13Tracker();
const POLL = { intervals: [250] };
/** A held Test run checks its services again every minute: it goes on within this once they answer. */
const RECHECK_MS = 120_000;

const servers: Server[] = [];
// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  for (const s of servers.splice(0)) await new Promise<void>((resolve) => s.close(() => resolve()));
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

function worktreeOf(dataDir: string, cardId: string): string | null {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT path FROM worktrees WHERE card_id = ?").get(cardId) as { path: string } | undefined;
    return row?.path ?? null;
  } finally {
    db.close();
  }
}

/** `SetTestSettings` with these fields; throws on any failure. */
async function setTestSettings(e: P13Env, fields: Record<string, string>): Promise<Record<string, unknown>> {
  const exit = await rawRpc(e.page, "SetTestSettings", { projectId: e.projectId, ...fields });
  if (!exit.ok) throw new Error(`SetTestSettings failed: ${exit.tag}`);
  return exit.value as Record<string, unknown>;
}

/** Gitignored (through `.git/info/exclude`, so the checkout stays clean) files in the project's checkout. */
function ignoredInCheckout(repo: string, files: Record<string, string>, ignore: ReadonlyArray<string>): void {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  appendFileSync(join(repo, ".git", "info", "exclude"), `${ignore.join("\n")}\n`);
}

/** A local port nothing listens on (a server's, once closed). */
const closedPort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const a = s.address();
      const port = typeof a === "object" && a !== null ? a.port : 0;
      s.close(() => resolve(port));
    });
  });

/** The board card's badge and the start of its note, as `badge|note` (as aft-564's spec reads it). */
const badgeOf = async (e: P13Env, title: string): Promise<string | null> => {
  const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as {
    cards: Array<{ title: string; badge: string | null; attentionNote?: string | null }>;
  };
  const found = snap.cards.find((x) => x.title === title);
  return found === undefined ? null : `${found.badge}|${found.attentionNote ?? ""}`;
};

/** The board card's wait reason, as the snapshot says. */
const waitingOf = async (e: P13Env, title: string): Promise<string | null> => {
  const snap = (await boardSnapshot(e.page, e.projectId)) as unknown as { cards: Array<{ title: string; waitingFor?: string | null }> };
  return snap.cards.find((x) => x.title === title)?.waitingFor ?? null;
};

test("declared-gitignored-files-are-copied-into-a-new-card-worktree", async () => {
  test.setTimeout(PIPELINE_TURN_MS * 6);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  ignoredInCheckout(
    e.repo,
    {
      ".env": "DATABASE_URL=postgres://localhost:5437/app\n",
      "apps/ios/Icons.xcassets/a.imageset/Contents.json": '{"images":[]}\n',
    },
    [".env", "apps/ios/Icons.xcassets/"],
  );
  const saved = await setTestSettings(e, { worktreeFiles: ".env\napps/ios/Icons.xcassets" });
  expect(saved["worktreeFiles"]).toBe(".env\napps/ios/Icons.xcassets");

  const c = await rpcCard(e.page, e.projectId, "echo-options aft596 worktree files");
  await rpcMove(e.page, c.id, "in_progress", 0);
  await expect.poll(async () => (await runsOf(e, c.id))[0] ?? null, { timeout: PIPELINE_TURN_MS * 2, ...POLL }).toBe("first:completed");

  // Both are in the card's worktree, copied from the checkout.
  const wt = worktreeOf(e.dataDir, c.id);
  expect(wt).not.toBeNull();
  expect(wt).not.toBe(e.repo);
  expect(readFileSync(join(wt!, ".env"), "utf8")).toBe("DATABASE_URL=postgres://localhost:5437/app\n");
  expect(existsSync(join(wt!, "apps/ios/Icons.xcassets/a.imageset/Contents.json"))).toBe(true);
  // No harness error on the card (an idle card shows no badge at all: read the board's snapshot).
  expect(await badgeOf(e, "echo-options aft596 worktree files")).not.toMatch(/^harness-error/);

  evidence("declared-gitignored-files-are-copied-into-a-new-card-worktree", { worktree: wt });
});

test("a-test-run-whose-service-is-down-waits-with-the-service-named-and-goes-on-once-it-answers", async () => {
  test.setTimeout(RECHECK_MS * 2 + PIPELINE_TURN_MS * 2);
  const e = await setupP13(tr, { AFTERMATH_TEST_SCRIPTED_AGENT: PIPELINE_FIXTURES_DIR });
  const port = await closedPort();
  await setTestSettings(e, { services: `Postgres 127.0.0.1:${port}` });

  const title = "aft596 needs postgres";
  const c = await rpcCard(e.page, e.projectId, title);
  await rpcMove(e.page, c.id, "test", 0);

  // On the board: the card waits for its service, named with its address: never a failed test.
  const waiting = card(e.page, title).getByTestId("card-waiting-for");
  await expect(waiting).toHaveAttribute("data-kind", "service", { timeout: PIPELINE_TURN_MS });
  await expect(waiting).toContainText(`Postgres at 127.0.0.1:${port} is not reachable`);
  const badge = card(e.page, title).getByTestId("card-badge");
  await expect(badge).not.toHaveAttribute("data-kind", "test-error");
  await expect(badge).not.toHaveAttribute("data-kind", "tests-failed");
  await screenshot(e.page, "a-test-run-whose-service-is-down-waits-with-the-service-named-and-goes-on-once-it-answers", "held");

  // Postgres comes up: at its next check the run goes on (no longer waiting for a service).
  servers.push(
    await new Promise<Server>((resolve) => {
      const s = createServer((sock) => sock.end()).listen(port, "127.0.0.1", () => resolve(s));
    }),
  );
  await expect.poll(() => waitingOf(e, title), { timeout: RECHECK_MS, ...POLL }).not.toBe("service");
  await expect(card(e.page, title).locator('[data-testid="card-waiting-for"][data-kind="service"]')).toHaveCount(0, { timeout: UI_MS });

  evidence("a-test-run-whose-service-is-down-waits-with-the-service-named-and-goes-on-once-it-answers", { port });
});

test("board-setup-suggests-the-worktree-files-and-services-of-a-project-like-rovenue", async () => {
  test.setTimeout(120_000);
  const e = await setupP13(tr);
  ignoredInCheckout(
    e.repo,
    {
      ".env": "DATABASE_URL=postgresql://u:p@localhost:5437/app\nREDIS_URL=redis://localhost:6381/0\n",
      "docker-compose.yml": "services:\n  db:\n    image: postgres:16\n    ports:\n      - '5437:5432'\n",
      "apps/ios/Generated/Icons.swift": "// generated\n",
      "node_modules/x/index.js": "",
    },
    [".env", "docker-compose.yml", "apps/ios/Generated/", "node_modules/"],
  );
  const exit = await rawRpc(e.page, "DetectBoardSetup", { projectId: e.projectId, rescan: true });
  if (!exit.ok) throw new Error(`DetectBoardSetup failed: ${exit.tag}`);
  const setup = exit.value as { worktreeFiles?: { suggested: string }; services?: { suggested: string } };
  const files = (setup.worktreeFiles?.suggested ?? "").split("\n");
  expect(files).toContain(".env");
  expect(files).toContain("apps/ios/Generated");
  expect(files.some((f) => f.startsWith("node_modules"))).toBe(false);
  expect((setup.services?.suggested ?? "").split("\n")).toEqual(["Postgres 127.0.0.1:5437", "Redis 127.0.0.1:6381"]);

  evidence("board-setup-suggests-the-worktree-files-and-services-of-a-project-like-rovenue", setup);
});
