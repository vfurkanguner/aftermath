import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { crc32, deflateSync } from "node:zlib";
import { loadCorpus, type Corpus } from "./markdown";
import { LONG_THREAD_SEED, seedLongThread } from "./seed";

/*
 * Phase 10's demo workspace (the audit's and `demo.mjs`'s data) and the 10k search corpus (the perf
 * tests'). Both write the app's SQLite file directly, in the engine's own row shapes, with the app
 * closed, after one boot created the schema (the seed.ts pattern). Node built-ins only at run time
 * (`demo.mjs` imports this file).
 *
 * Badges: `interrupted`, `failed` and "Account needs login" are stored state (a card's `attention`,
 * and for the login one its latest run's `turn-failed` carrying `reason: account-login-required`).
 * `running`, `queued` and `needs-approval` are live engine state: the seed leaves three cards in
 * To do whose titles pick the scripted fixtures (`hang …`, `ask …`) and `startDemoLiveBadges` in
 * the specs moves them to In Progress once the app runs (max running 2, so the third queues).
 */

const DB_FILE = "aftermath.db";
const AGENT = "claude";
const MODEL = "default";
const USAGE_MODEL = "claude-sonnet-4-6";
const GIT_IDENTITY = ["-c", "user.name=Aftermath E2E", "-c", "user.email=e2e@aftermath.invalid", "-c", "init.defaultBranch=main", "-c", "commit.gpgsign=false"];
const DAY_MS = 86_400_000;
const USAGE_DAYS = 30;
const DELTA_CHARS = 48;
export const SECOND_ACCOUNT = { id: "acct-demo-work", name: "Work" } as const;
/** The demo's fake `~/.claude.json`: two user-scope MCP servers (T13). */
export const DEMO_SHARED_MCP = {
  mcpServers: { "demo-files": { command: "/bin/echo", args: ["files"] }, "demo-docs": { type: "http", url: "http://127.0.0.1:9/mcp" } },
} as const;
const DEFAULT_ACCOUNT_ID = "claude-default";

/** Every corpus but the hostile one cycles through the demo replies (that one gets its own thread). */
const DEMO_CORPORA: readonly Corpus[] = ["rich", "math", "mermaid", "alerts", "footnotes", "tables-wide", "currency"];

/** Sizes of the demo workspace (plan T5 Produces). */
export const DEMO = {
  threads: 40,
  longTurns: LONG_THREAD_SEED.turns,
  /** atlas-web: 20 areas × 10 features × 10 files = 2 000 files, plus the needle file. */
  areas: 20,
  features: 10,
  filesPerFeature: 10,
  cards: 25,
  bookmarkedTurns: [3, 120] as const,
  /** Every n-th reply starts with a line holding a link (the turn rail's preview). */
  linkEvery: 3,
} as const;

/** Distinct words placed once each, for the search and audit screens. */
export const DEMO_NEEDLES = {
  threadTitle: "zephyrtitle",
  reply: "zephyrreply",
  prompt: "zephyrprompt",
  cardTitle: "zephyrcard",
  cardDescription: "zephyrdesc",
  nestedFile: "spotlight-target",
  ignoredFile: "ignored-needle",
  farTurn: "farturnneedle",
} as const;

export type DemoWorkspace = {
  projectIds: Record<string, string>;
  threadIds: Record<string, string>;
  cardIds: Record<string, string>;
  needles: Record<string, string>;
};

/** What the seed also hands back for the specs (a superset of `DemoWorkspace`). */
export type DemoSeed = DemoWorkspace & {
  repos: Record<string, string>;
  longThreadId: string;
  longTurnIds: string[];
  bookmarkedTurnIds: string[];
  /** Card titles `startDemoLiveBadges` moves to In Progress, in order: running, needs approval, queued. */
  liveCardIds: { running: string; approval: string; queued: string };
  /** T12: the demo's worktree chat, created once the app runs (`prepareWorktreeChat`). */
  worktreeThreadId?: string;
  /** The project whose board carries every badge. */
  boardProjectId: string;
};

type Body = { type: string } & Record<string, unknown>;

function gitIn(home: string, repo: string, ...args: string[]): void {
  execFileSync("git", [...GIT_IDENTITY, ...args], {
    cwd: repo,
    stdio: "ignore",
    env: { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" },
  });
}

/** A solid-colour RGB PNG (the demo's kept failure screenshot). */
function demoPng(width: number, height: number, rgb: readonly [number, number, number]): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const pixel = Buffer.from(rgb);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: width }, () => pixel)]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Spec copy (plan Global Constraints). */
const DEMO_TEST_COPY = { failed: "Tests failed", setUp: "Set up e2e for this project" } as const;
const TEST_REPORTS_DIR = "test-reports";

/**
 * Three phase-13 cards: "Fix the checkout total" (In progress, tests failed, a kept report with a
 * screenshot and an HTML page), "Add the cart smoke test" (Test, no e2e setup) and "Check the
 * empty cart" (Done, tests passed). Reports are written where the server keeps them.
 */
function seedTestCards(
  db: DatabaseSync,
  dataDir: string,
  now: number,
  card: (key: string, col: string, title: string, extra?: { threadId?: string | null; attention?: string | null; lastError?: string | null }) => string,
  cardThread: (title: string) => string,
): void {
  const at = new Date(now - 60 * 60 * 1000).toISOString();
  const insertRun = db.prepare(
    `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, error, requested_at, started_at, ended_at, test_report)
     VALUES (?, ?, 1, 'test', ?, ?, '', 0, ?, ?, ?, ?, ?)`,
  );
  const keep = (runId: string): string => {
    const dir = join(dataDir, TEST_REPORTS_DIR, runId);
    mkdirSync(join(dir, "screenshots"), { recursive: true, mode: 0o700 });
    return dir;
  };
  {
    const title = "Fix the checkout total";
    const id = card("testsFailed", "in_progress", title, { threadId: cardThread(title), attention: "tests-failed", lastError: DEMO_TEST_COPY.failed });
    const runId = randomUUID();
    const dir = keep(runId);
    const shot = join(dir, "screenshots", "0.png");
    writeFileSync(shot, demoPng(320, 200, [0x3a, 0x42, 0x4e]));
    writeFileSync(join(dir, "report.json"), "{}\n");
    writeFileSync(join(dir, "report.html"), "<!doctype html><title>e2e report</title><h1>Checkout</h1>\n");
    const report = {
      passed: 4,
      failed: 2,
      durationMs: 12_400,
      failures: [
        {
          name: "tests/checkout.e2e.ts › the total updates with the quantity",
          message: 'expect(locator).toHaveText(expected)\n\nExpected: "$24.00"\nReceived: "$12.00"\n\n  at tests/checkout.e2e.ts:18:41',
          screenshot: shot,
        },
        { name: "tests/checkout.e2e.ts › a coupon lowers the total", message: "Timed out after 5000 ms waiting for getByRole('button', { name: 'Apply' })" },
      ],
      reportPath: join(dir, "report.html"),
      // UI 5: a failure that fails on main too, with a long name and a long message (the
      // drawer's long-failure layout: the message folds to six lines, nothing scrolls sideways).
      preExisting: [
        {
          name: `tests/a-very-long-folder-name/checkout-and-payment-flows.e2e.ts › the cart › ${"keeps every line item when the page reloads ".repeat(3).trim()}`,
          message: Array.from({ length: 40 }, (_, i) => `  at Object.<anonymous> (tests/checkout-and-payment-flows.e2e.ts:${i + 10}:${i + 3}) ${"x".repeat(i % 3 === 0 ? 140 : 20)}`).join("\n"),
        },
      ],
    };
    insertRun.run(runId, id, "failed", title, DEMO_TEST_COPY.failed, at, at, at, JSON.stringify(report));
  }
  {
    // UI 5: a card whose review used up its rounds, with findings of every severity, long texts
    // and a long path (the drawer's Review tab and its long-findings layout), and some activity.
    const title = "Tidy the cart totals";
    const id = card("reviewStuck", "in_progress", title, { threadId: cardThread(title), attention: "rounds-exhausted" });
    db.prepare("UPDATE cards SET auto_rounds = 3 WHERE id = ?").run(id);
    const longText = (lead: string) =>
      `${lead} ${"The total is computed twice, once in the cart and once in the summary, and the two can drift apart when a coupon applies after the quantity changes. ".repeat(4).trim()}`;
    const review = {
      verdict: "changes",
      summary: `Three things block this change and two are smaller. ${"The cart now rounds each line before summing, which changes totals for multi-quantity items; the summary still sums first. ".repeat(3).trim()}`,
      findings: [
        { severity: "minor", file: "src/cart/summary.tsx", line: 88, text: longText("The label reads oddly.") },
        { severity: "blocker", file: "src/cart/a-really-long-directory-name/with-more-nesting/totals-computation-helpers.ts", line: 1204, text: longText("Totals drift.") },
        { severity: "nit", text: "Trailing whitespace in the test name." },
        { severity: "major", file: "src/cart/coupon.ts", line: 12, text: longText("The coupon applies twice.") },
        { severity: "blocker", file: "src/cart/totals.ts", line: 40, text: "Rounding happens per line." },
      ],
      previous: [
        { finding: 1, status: "fixed" },
        { finding: 2, status: "not-fixed", note: "still rounds per line" },
      ],
    };
    db.prepare(
      `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, error, requested_at, started_at, ended_at, review_report)
       VALUES (?, ?, 1, 'review', 'completed', ?, '', 0, NULL, ?, ?, ?, ?)`,
    ).run(randomUUID(), id, title, at, at, at, JSON.stringify(review));
    const activity = db.prepare("INSERT INTO card_activity (id, card_id, at, text, actor) VALUES (?, ?, ?, ?, NULL)");
    const lines = [
      "Created in To do",
      "Moved to In progress",
      "Review requested changes → fix run 1/3",
      `Review requested changes: ${"the totals still drift when a coupon applies after the quantity changes; ".repeat(3).trim()}`,
      "Moved to In progress by Claude for the owner",
    ];
    lines.forEach((text, i) => activity.run(randomUUID(), id, new Date(now - (lines.length - i) * 20 * 60 * 1000).toISOString(), text));
  }
  card("testError", "test", "Add the cart smoke test", { attention: "test-error", lastError: DEMO_TEST_COPY.setUp });
  {
    const title = "Check the empty cart";
    const id = card("testsPassed", "done", title, { threadId: cardThread(title) });
    const runId = randomUUID();
    const dir = keep(runId);
    writeFileSync(join(dir, "report.json"), "{}\n");
    const report = { passed: 6, failed: 0, durationMs: 8_200, failures: [], reportPath: join(dir, "report.json") };
    insertRun.run(runId, id, "completed", title, null, at, at, at, JSON.stringify(report));
  }
}

function writeFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The three scratch repos under `<home>/demo-projects`. */
function makeDemoRepos(home: string): Record<string, string> {
  const root = join(home, "demo-projects");
  const repos = { atlas: join(root, "atlas-web"), beacon: join(root, "beacon-api"), comet: join(root, "comet-docs") };
  for (const repo of Object.values(repos)) mkdirSync(repo, { recursive: true });
  // atlas-web: ~2 000 files across nested dirs, and one deep needle file.
  for (let a = 1; a <= DEMO.areas; a++) {
    for (let f = 1; f <= DEMO.features; f++) {
      for (let n = 1; n <= DEMO.filesPerFeature; n++) {
        const p2 = (x: number) => String(x).padStart(2, "0");
        writeFile(join(repos.atlas, "src", `area-${p2(a)}`, `feature-${p2(f)}`, `file-${p2(n)}.ts`), `export const v${a}_${f}_${n} = ${n};\n`);
      }
    }
  }
  writeFile(join(repos.atlas, "src/deep/nested", DEMO_NEEDLES.nestedFile, "needle-file.ts"), "export const needle = true;\n");
  writeFile(join(repos.atlas, "README.md"), "# atlas-web\n");
  // beacon-api: a `.gitignore`d dir with a file that must never be found.
  writeFile(join(repos.beacon, ".gitignore"), "build/\n");
  writeFile(join(repos.beacon, "src/server.ts"), "export const port = 8080;\n");
  writeFile(join(repos.beacon, "build", `${DEMO_NEEDLES.ignoredFile}.txt`), "ignored\n");
  // comet-docs: small, so the board's live cards create their worktrees fast.
  writeFile(join(repos.comet, "README.md"), "# comet-docs\n");
  writeFile(join(repos.comet, "docs/guide.md"), "# Guide\n");
  for (const repo of Object.values(repos)) {
    gitIn(home, repo, "init", "-q");
    gitIn(home, repo, "add", ".");
    gitIn(home, repo, "commit", "-q", "-m", "init");
  }
  return Object.fromEntries(Object.entries(repos).map(([k, v]) => [k, realpathSync(v)]));
}

const usageBody = (turn: number, accountTokens: number): Body => {
  const uncached = 200 + ((turn * 37) % 900) + accountTokens;
  const cacheRead = 1_000 + ((turn * 53) % 4_000);
  const cacheWrite = 100 + ((turn * 11) % 500);
  const output = 300 + ((turn * 29) % 1_500);
  const costUsd = Math.round(((uncached + cacheRead / 10 + cacheWrite + output * 5) / 1e6) * 3 * 1e4) / 1e4;
  const inputTokens = uncached + cacheRead + cacheWrite;
  return {
    type: "usage",
    inputTokens,
    outputTokens: output,
    costUsd,
    cacheReadTokens: cacheRead,
    cacheCreationTokens: cacheWrite,
    model: USAGE_MODEL,
    models: [{ model: USAGE_MODEL, inputTokens, outputTokens: output, cacheReadTokens: cacheRead, cacheCreationTokens: cacheWrite, costUsd }],
  };
};

function chunks(text: string, size: number): string[] {
  const points = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < points.length; i += size) out.push(points.slice(i, i + size).join(""));
  return out;
}

const tableExists = (db: DatabaseSync, name: string): boolean => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;

/**
 * Seeds the demo workspace (plan T5 Produces) into a migrated database. The app must be closed;
 * `home` is the scratch home (the repos go to `<home>/demo-projects`, git runs with that home).
 */
export function seedDemoWorkspace(dataDir: string, home: string, opts: { turns?: number } = {}): DemoSeed {
  const dbPath = join(dataDir, DB_FILE);
  if (!existsSync(dbPath)) throw new Error("seedDemoWorkspace: boot the app once first (no database)");
  const repos = makeDemoRepos(home);
  // T13: a scratch `~/.claude.json` with two fake servers, shared with the "Work" account (the
  // file phase 9's seedHome left there is a mode-000 canary: replaced, never read).
  const sharedMcp = join(home, ".claude.json");
  if (existsSync(sharedMcp)) {
    chmodSync(sharedMcp, 0o600);
    rmSync(sharedMcp, { force: true });
  }
  writeFileSync(sharedMcp, `${JSON.stringify(DEMO_SHARED_MCP, null, 2)}\n`, { mode: 0o600 });
  const db = new DatabaseSync(dbPath);
  const projectIds: Record<string, string> = {};
  const threadIds: Record<string, string> = {};
  const cardIds: Record<string, string> = {};
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    if (!tableExists(db, "projects") || !tableExists(db, "cards")) throw new Error("seedDemoWorkspace: the database has no schema");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN");
    try {
      const insertProject = db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)");
      for (const [key, path] of Object.entries(repos)) {
        const id = randomUUID();
        insertProject.run(id, path.slice(path.lastIndexOf("/") + 1), path, iso(now - 40 * DAY_MS));
        projectIds[key] = id;
      }
      // A second account (phase 9), so the account picker, chips and usage filter have two rows.
      if (tableExists(db, "accounts")) {
        const configDir = join(dataDir, "accounts", SECOND_ACCOUNT.id, "config");
        mkdirSync(configDir, { recursive: true, mode: 0o700 });
        db.prepare("INSERT OR IGNORE INTO accounts (id, kind, name, config_dir, managed, share_setup, created_at) VALUES (?, 'claude', ?, ?, 1, 0, ?)").run(
          SECOND_ACCOUNT.id,
          SECOND_ACCOUNT.name,
          configDir,
          iso(now - 30 * DAY_MS),
        );
      }
      const hasAccounts = tableExists(db, "accounts");
      const insertThread = db.prepare(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const setAccount = hasAccounts ? db.prepare("UPDATE threads SET account_id = ? WHERE id = ?") : null;
      const insertMessage = db.prepare("INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)");
      const projectKeys = Object.keys(projectIds);
      let corpusTurn = 0;
      for (let t = 0; t < DEMO.threads; t++) {
        const id = randomUUID();
        const projectKey = projectKeys[t % projectKeys.length]!;
        const corpus = DEMO_CORPORA[t % DEMO_CORPORA.length]!;
        const title = t === 0 ? `Release checklist ${DEMO_NEEDLES.threadTitle}` : `${corpus.replace("-", " ")} walkthrough ${String(t + 1).padStart(2, "0")}`;
        const startMs = now - (DEMO.threads - t) * (USAGE_DAYS * DAY_MS / DEMO.threads);
        const turns = (t % 4) + 1;
        insertThread.run(id, projectIds[projectKey]!, title, AGENT, MODEL, "auto", `scripted-${id}`, iso(startMs), iso(startMs + turns * 60_000));
        if (setAccount !== null) setAccount.run(t % 2 === 0 ? DEFAULT_ACCOUNT_ID : SECOND_ACCOUNT.id, id);
        threadIds[t === 0 ? "needle" : `t${String(t + 1).padStart(2, "0")}`] = id;
        let seq = 0;
        for (let n = 1; n <= turns; n++) {
          corpusTurn++;
          const turnId = randomUUID();
          const at = iso(startMs + n * 60_000);
          const put = (body: Body) => insertMessage.run(id, ++seq, turnId, body.type, JSON.stringify(body), at);
          const turnCorpus = DEMO_CORPORA[(t + n - 1) % DEMO_CORPORA.length]!;
          const prompt = t === 1 && n === 1 ? `Find the ${DEMO_NEEDLES.prompt} for me` : `Show me the ${turnCorpus} example (${n})`;
          const lead = corpusTurn % DEMO.linkEvery === 0 ? `See https://example.com/demo-${corpusTurn} first.\n\n` : "";
          const needle = t === 2 && n === 1 ? `The answer mentions ${DEMO_NEEDLES.reply} once.\n\n` : "";
          const reply = `${lead}${needle}${loadCorpus(turnCorpus)}`;
          put({ type: "user-message", text: prompt });
          put({ type: "turn-started", agent: AGENT, model: MODEL, permissionMode: "auto" });
          put({ type: "session", sessionId: `scripted-${id}` });
          for (const text of chunks(reply, DELTA_CHARS)) put({ type: "text-delta", partId: `${turnId}-text-0`, text });
          put(usageBody(corpusTurn, t % 2 === 0 ? 0 : 400));
          put({ type: "turn-completed" });
        }
      }
      // The hostile corpus, in its own thread (the audit reaches it only on purpose).
      {
        const id = randomUUID();
        insertThread.run(id, projectIds.beacon!, "Hostile markdown check", AGENT, MODEL, "auto", `scripted-${id}`, iso(now - DAY_MS), iso(now - DAY_MS));
        threadIds.hostile = id;
        const turnId = randomUUID();
        let seq = 0;
        const at = iso(now - DAY_MS);
        const put = (body: Body) => insertMessage.run(id, ++seq, turnId, body.type, JSON.stringify(body), at);
        put({ type: "user-message", text: "Render the hostile corpus" });
        put({ type: "turn-started", agent: AGENT, model: MODEL, permissionMode: "auto" });
        for (const text of chunks(loadCorpus("adversarial"), DELTA_CHARS * 8)) put({ type: "text-delta", partId: `${turnId}-text-0`, text });
        put(usageBody(1, 0));
        put({ type: "turn-completed" });
      }

      // ~25 cards over every column of comet-docs, each stored badge, and three live-badge cards.
      const board = projectIds.comet!;
      const insertCard = db.prepare(
        `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, thread_id, attention, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const ranks = new Map<string, number>();
      const rank = (col: string): string => {
        const i = ranks.get(col) ?? 0;
        ranks.set(col, i + 1);
        return `a${"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[i]}`;
      };
      const card = (key: string, col: string, title: string, extra: { description?: string; mode?: string; threadId?: string | null; attention?: string | null; lastError?: string | null } = {}): string => {
        const id = randomUUID();
        insertCard.run(
          id,
          board,
          col,
          rank(col),
          title,
          extra.description ?? "",
          AGENT,
          MODEL,
          extra.mode ?? "auto",
          extra.threadId ?? null,
          extra.attention ?? null,
          extra.lastError ?? null,
          iso(now - 3 * DAY_MS),
          iso(now - DAY_MS),
        );
        cardIds[key] = id;
        return id;
      };
      const cardThread = (title: string): string => {
        const id = randomUUID();
        insertThread.run(id, board, title, AGENT, MODEL, "auto", null, iso(now - 2 * DAY_MS), iso(now - 2 * DAY_MS));
        return id;
      };
      const plain = ["Write the onboarding guide", "Audit the colour tokens", "Draft the release notes", "Trim the bundle", "Sketch the settings layout"];
      plain.forEach((t, i) => card(`backlog${i + 1}`, "backlog", t));
      card("needle", "todo", `Spotlight ${DEMO_NEEDLES.cardTitle} checklist`, {
        description: `Check ${DEMO_NEEDLES.cardDescription}.\n\n| Step | Done |\n| :-- | :-: |\n| index | yes |\n\n> [!WARNING]\n> Keep the CSP unchanged.\n\nCost model: $O(n \\log n)$.`,
      });
      ["Polish the empty states", "Tighten the dock tabs", "Review the card drawer copy"].forEach((t, i) => card(`todo${i + 1}`, "todo", t));
      card("liveRunning", "todo", "hang demo running card");
      card("liveApproval", "todo", "ask demo approval card", { mode: "ask" });
      card("liveQueued", "todo", "hang demo queued card");
      // Stored badges in In Progress.
      card("interrupted", "in_progress", "Migrate the search index", { threadId: cardThread("Migrate the search index"), attention: "interrupted" });
      card("failed", "in_progress", "Fix the flaky test", { threadId: cardThread("Fix the flaky test"), attention: "failed", lastError: "Simulated agent failure" });
      {
        const threadId = cardThread("Rotate the deploy key");
        const id = card("loginRequired", "in_progress", "Rotate the deploy key", { threadId, attention: "failed", lastError: "Account needs login" });
        const turnId = randomUUID();
        const at = iso(now - 2 * DAY_MS);
        let seq = 0;
        const put = (body: Body) => insertMessage.run(threadId, ++seq, turnId, body.type, JSON.stringify(body), at);
        put({ type: "user-message", text: "Rotate the deploy key" });
        put({ type: "turn-started", agent: AGENT, model: MODEL, permissionMode: "auto" });
        put({ type: "turn-failed", message: "Account needs login", reason: "account-login-required" });
        db.prepare(
          `INSERT INTO card_runs (id, card_id, seq, kind, state, title_snapshot, description_snapshot, content_rev, turn_id, error, requested_at, started_at, ended_at)
           VALUES (?, ?, 1, 'first', 'failed', ?, '', 0, ?, 'Account needs login', ?, ?, ?)`,
        ).run(randomUUID(), id, "Rotate the deploy key", turnId, at, at, at);
      }
      ["Ship the review pane", "Wire the usage filter", "Fix the terminal resize", "Name the icon buttons", "Check the focus rings"].forEach((t, i) =>
        card(`review${i + 1}`, "review", t),
      );
      ["Bootstrap the repo", "Pick the colour tokens", "Set up the CI", "Write the spec"].forEach((t, i) => card(`done${i + 1}`, "done", t));
      // Phase 13 Task 3: the test states the drawer shows (a kept report, a test error, a pass).
      seedTestCards(db, dataDir, now, card, cardThread);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }

  // The 500-turn thread (phase 4b's generator), its far-turn needle and two bookmarks.
  const long = seedLongThread(dataDir, { ...LONG_THREAD_SEED, turns: opts.turns ?? DEMO.longTurns, projectId: projectIds.atlas! });
  threadIds.long = long.threadId;
  const db2 = new DatabaseSync(dbPath);
  let longTurnIds: string[] = [];
  const bookmarkedTurnIds: string[] = [];
  try {
    longTurnIds = (db2.prepare("SELECT turn_id AS t FROM messages WHERE thread_id = ? AND type = 'user-message' ORDER BY seq").all(long.threadId) as { t: string }[]).map((r) => r.t);
    db2
      .prepare("UPDATE messages SET body = json_set(body, '$.text', json_extract(body, '$.text') || ' ' || ?) WHERE thread_id = ? AND turn_id = ? AND type = 'user-message'")
      .run(DEMO_NEEDLES.farTurn, long.threadId, longTurnIds[2]!);
    if (tableExists(db2, "bookmarks")) {
      const insert = db2.prepare("INSERT OR IGNORE INTO bookmarks (thread_id, turn_id, created_ms) VALUES (?, ?, ?)");
      for (const n of DEMO.bookmarkedTurns) {
        const turnId = longTurnIds[n - 1];
        if (turnId === undefined) continue;
        insert.run(long.threadId, turnId, now - n * 1_000);
        bookmarkedTurnIds.push(turnId);
      }
    }
  } finally {
    db2.close();
  }
  return {
    projectIds,
    threadIds,
    cardIds,
    needles: { ...DEMO_NEEDLES },
    repos,
    longThreadId: long.threadId,
    longTurnIds,
    bookmarkedTurnIds,
    liveCardIds: { running: cardIds.liveRunning!, approval: cardIds.liveApproval!, queued: cardIds.liveQueued! },
    boardProjectId: projectIds.comet!,
  };
}

// ---------------------------------------------------------------- the 10k search corpus

/** The perf corpus (Global Constraints: 10k turns / 500 threads / 300 cards / 20k paths). */
export const SEARCH_10K = { turns: 10_000, threads: 500, cards: 300, paths: 20_000, projects: 5, seed: 10, dirs: 200 } as const;

const VOCABULARY = [
  "alpha", "bravo", "cobalt", "delta", "ember", "falcon", "garnet", "harbor", "indigo", "juniper",
  "kestrel", "lumen", "meridian", "nebula", "onyx", "prism", "quartz", "raven", "saffron", "tundra",
  "umber", "vertex", "willow", "xenon", "yarrow", "zenith", "deploy", "deployment", "pipeline", "cache",
  "index", "schema", "migration", "renderer", "spotlight", "terminal", "worktree", "review", "commit", "branch",
] as const;

/** A small deterministic PRNG (mulberry32), so every run seeds the same corpus. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

export type Search10k = { projectIds: string[]; repo: string; threadIds: string[]; queries: string[]; turns: number };

/**
 * Seeds the 10k-turn search corpus into a migrated database (the app closed): 5 projects, 500
 * threads, 10 000 turns of vocabulary prose, 300 cards, and a 20 000-path git repo (untracked
 * files: `git ls-files --others` lists them) as the first project. Returns 40 queries (words,
 * prefixes and two-word queries) for the perf tests.
 */
export function seedSearchCorpus10k(dataDir: string): Search10k {
  const rand = prng(SEARCH_10K.seed);
  const word = () => VOCABULARY[Math.floor(rand() * VOCABULARY.length)]!;
  const sentence = (n: number) => Array.from({ length: n }, word).join(" ");
  const root = join(dirname(dataDir), "search-10k");
  const repo = join(root, "paths-repo");
  mkdirSync(repo, { recursive: true });
  const perDir = SEARCH_10K.paths / SEARCH_10K.dirs;
  for (let d = 0; d < SEARCH_10K.dirs; d++) {
    const dir = join(repo, "pkg", `${word()}-${d}`, "src");
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perDir; f++) writeFileSync(join(dir, `${word()}-${f}.ts`), "");
  }
  // Review M8: git runs on a scratch home inside the corpus root (HOME, XDG_CONFIG_HOME and the
  // global config all point there, system config off), never on the runner's own home.
  const gitHome = join(root, "git-home");
  mkdirSync(join(gitHome, ".config"), { recursive: true });
  writeFileSync(join(gitHome, ".gitconfig"), "[user]\n\tname = Aftermath E2E\n\temail = e2e@aftermath.invalid\n[init]\n\tdefaultBranch = main\n");
  gitIn(gitHome, repo, "init", "-q");
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  const projectIds: string[] = [];
  const threadIds: string[] = [];
  const now = Date.now();
  const iso = (ms: number) => new Date(ms).toISOString();
  try {
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN");
    try {
      const insertProject = db.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)");
      for (let p = 0; p < SEARCH_10K.projects; p++) {
        const id = randomUUID();
        const path = p === 0 ? realpathSync(repo) : join(root, `project-${p}`);
        if (p !== 0) mkdirSync(path, { recursive: true });
        insertProject.run(id, p === 0 ? "paths-repo" : `project-${p}`, path, iso(now - 90 * DAY_MS));
        projectIds.push(id);
      }
      const insertThread = db.prepare(
        `INSERT INTO threads (id, project_id, title, agent, model, permission_mode, agent_session_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      );
      for (let t = 0; t < SEARCH_10K.threads; t++) {
        const id = randomUUID();
        insertThread.run(id, projectIds[t % projectIds.length]!, `${sentence(3)} ${t}`, AGENT, MODEL, "auto", iso(now - 60 * DAY_MS), iso(now));
        threadIds.push(id);
      }
      const insertMessage = db.prepare("INSERT INTO messages (thread_id, seq, turn_id, type, body, at) VALUES (?, ?, ?, ?, ?, ?)");
      const seqs = new Map<string, number>();
      for (let i = 0; i < SEARCH_10K.turns; i++) {
        const threadId = threadIds[i % threadIds.length]!;
        const turnId = randomUUID();
        const at = iso(now - (SEARCH_10K.turns - i) * 60_000);
        let seq = seqs.get(threadId) ?? 0;
        const put = (body: Body) => insertMessage.run(threadId, ++seq, turnId, body.type, JSON.stringify(body), at);
        put({ type: "user-message", text: sentence(8) });
        put({ type: "turn-started", agent: AGENT, model: MODEL, permissionMode: "auto" });
        put({ type: "text-delta", partId: `${turnId}-text-0`, text: `${sentence(40)}.\n\n${sentence(30)}.` });
        put({ type: "turn-completed" });
        seqs.set(threadId, seq);
      }
      const insertCard = db.prepare(
        `INSERT INTO cards (id, project_id, column_id, rank, title, description, agent, model, permission_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'auto', ?, ?)`,
      );
      const columns = ["backlog", "todo", "in_progress", "review", "done"];
      const counters = new Map<string, number>();
      for (let c = 0; c < SEARCH_10K.cards; c++) {
        const projectId = projectIds[c % projectIds.length]!;
        const column = columns[c % columns.length]!;
        const key = `${projectId}:${column}`;
        const i = counters.get(key) ?? 0;
        counters.set(key, i + 1);
        // Base-62 two-digit fractional-indexing keys: a00…, never ending in 0.
        const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
        const rank = `b${digits[Math.floor(i / 61)]}${digits[(i % 61) + 1]}`;
        insertCard.run(randomUUID(), projectId, column, rank, `${sentence(3)} card ${c}`, sentence(20), AGENT, MODEL, iso(now - DAY_MS), iso(now));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
  const queries: string[] = [];
  for (let q = 0; q < 40; q++) {
    const w = VOCABULARY[q % VOCABULARY.length]!;
    queries.push(q % 3 === 0 ? w.slice(0, 3) : q % 3 === 1 ? w : `${w} ${VOCABULARY[(q * 7) % VOCABULARY.length]}`);
  }
  return { projectIds, repo: realpathSync(repo), threadIds, queries, turns: SEARCH_10K.turns };
}
