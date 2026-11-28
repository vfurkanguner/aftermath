// Phase 9 (Task 9), the fake-API tier (spec R9 tier b): the REAL bundled `claude` and the REAL
// seatbelt, against a loopback Messages-API stand-in (`AFTERMATH_TEST_CLAUDE_API`) that scripts
// each Bash call. Task 0's S1 showed the CLI runs this way, so nothing here is `fixme`.
//
// Free and isolated, for every test:
// - only non-default accounts with managed (scratch) config dirs run: the fake-API mode refuses the
//   default account (whose login is the owner's Keychain item), and `cli-default-account-refused`
//   proves no CLI is spawned for it;
// - the stand-in and the egress blackhole bind 127.0.0.1; the key is the fake one; HTTP(S)_PROXY
//   point at the blackhole and a `security` shim is first on PATH;
// - before any turn the boot line must say `sdk (test api)` (fail closed: never a real API);
// - scratch home per test; the "outside" dir is under e2e/test-results (outside both temp roots,
//   which R6 lets Bash write, and outside the owner's home).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { branches, cardDetail, git, makeBoardRepo, rpcCard, rpcMove, type CardDetailView } from "./helpers/board";
import { panelOf } from "./helpers/dock";
import { launchApp, type Launched } from "./helpers/launch";
import { descendantsOf, psAll } from "./helpers/packaged";
import { appServerPid } from "./helpers/perf";
import { repoName } from "./helpers/project";
import { bashTurn, startBlackhole, startFakeAnthropic, type Blackhole, type FakeAnthropic } from "./helpers/fake-anthropic";
import {
  addProjectRpc,
  connected,
  createAccount,
  createThread,
  dbAll,
  DIAGNOSTICS_ENV,
  FAKE_API_KEY,
  FAKE_CLAUDE_AUTH,
  makeOutsideDir,
  p9,
  removeDir,
  scratchRel,
  seedHome,
  sendRpc,
  storedEvents,
  waitTurnEnd,
  type AccountView,
  type ScratchHome,
} from "./helpers/phase9";

const { screenshot, evidence, record, writeReport } = p9;

const TEST_MS = 180_000;
const UI_MS = 15_000;
const CLI_TURN_MS = 90_000;
const CARD_RUN_MS = 120_000;
const TEST_API_LOG = "sdk (test api)";
const NOT_PERMITTED = /operation not permitted/i;
const LOOPBACK_PEER = /^(127\.0\.0\.1|\[::1\]|localhost|\*)(:\d+)?$/;
const SECURITY_EXIT_NOT_FOUND = 44;
const SPAWN_POLL_MS = 20;

let apps: Launched[] = [];
let homes: ScratchHome[] = [];
let cleanups: (() => void | Promise<void>)[] = [];

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  try {
    for (const a of apps) await a.app.close().catch(() => undefined);
    for (const c of cleanups) await Promise.resolve(c()).catch(() => undefined);
    for (const h of homes) h.cleanup();
  } finally {
    apps = [];
    homes = [];
    cleanups = [];
  }
});
test.afterAll(() => writeReport());

type CliEnv = {
  h: ScratchHome;
  launched: Launched;
  page: Page;
  dataDir: string;
  repo: string;
  projectId: string;
  stand: FakeAnthropic;
  hole: Blackhole;
  /** Peers `lsof` saw on the CLI children while they talked to the stand-in. */
  peers: Set<string>;
};

/** A `security` that never reaches the Keychain: logs nothing sensitive, answers "not found". */
function securityShim(root: string): string {
  const dir = join(root, "shim-bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "security"), `#!/bin/sh\nexit ${SECURITY_EXIT_NOT_FOUND}\n`, { mode: 0o755 });
  return dir;
}

/** `lsof -nP -i` peers of every `claude` below the server (loopback only is the expectation). */
function samplePeers(serverPid: number, into: Set<string>): void {
  for (const row of descendantsOf(serverPid, psAll())) {
    if (!/claude/.test(row.command)) continue;
    let out = "";
    try {
      out = execFileSync("lsof", ["-nP", "-a", "-p", String(row.pid), "-i"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      continue;
    }
    for (const line of out.split("\n").slice(1)) {
      const name = line.trim().split(/\s+/).at(-2) ?? "";
      for (const end of name.split("->")) if (end !== "") into.add(end.replace(/\s*\(.*\)$/, ""));
    }
  }
}

async function setupCli(): Promise<CliEnv> {
  const h = seedHome();
  homes.push(h);
  const stand = await startFakeAnthropic(FAKE_API_KEY);
  const hole = await startBlackhole();
  cleanups.push(() => stand.close(), () => hole.close());
  mkdirSync(join(h.home, ".cache"), { recursive: true });
  const launched = await launchApp(
    {
      ...DIAGNOSTICS_ENV,
      AFTERMATH_TEST_CLAUDE_API: stand.url,
      AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH,
      HTTPS_PROXY: hole.url,
      HTTP_PROXY: hole.url,
      NO_PROXY: "127.0.0.1,localhost",
      PATH: `${securityShim(h.root)}:${process.env.PATH ?? ""}`,
    },
    { dataDir: h.dataDir, home: h.home },
  );
  apps.push(launched);
  await connected(launched.page);
  // Fail closed: the real CLI must only ever talk to the stand-in.
  await expect.poll(() => launched.output().includes(TEST_API_LOG), { timeout: UI_MS }).toBe(true);
  const repo = makeBoardRepo();
  cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  const projectId = await addProjectRpc(launched.page, repo);
  await expect(launched.page.getByTestId("project-row").filter({ hasText: repoName(repo) })).toBeVisible({ timeout: UI_MS });
  const peers = new Set<string>();
  const serverPid = await appServerPid(launched.page);
  stand.onRequest(() => samplePeers(serverPid, peers));
  return { h, launched, page: launched.page, dataDir: launched.dataDir, repo, projectId, stand, hole, peers };
}

const shot = (page: Page, t: string, step: string): Promise<void> => screenshot(page, t, step);

function outsideDir(): string {
  const dir = makeOutsideDir();
  cleanups.push(() => removeDir(dir));
  return dir;
}

/** `.jsonl` transcripts below `<dir>/projects`, relative names only. */
function transcripts(dir: string): string[] {
  const root = join(dir, "projects");
  if (!existsSync(root)) return [];
  return (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).sort();
}

async function waitCard(page: Page, cardId: string, ok: (d: CardDetailView) => boolean): Promise<CardDetailView> {
  let last: CardDetailView | undefined;
  await expect
    .poll(
      async () => {
        last = await cardDetail(page, cardId);
        return ok(last);
      },
      { timeout: CARD_RUN_MS, intervals: [200] },
    )
    .toBe(true);
  return last!;
}

const loopbackOnly = (peers: Set<string>): boolean => [...peers].every((p) => LOOPBACK_PEER.test(p));

test("cli-sandbox-blocks-outside-write", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-outside-write";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const outside = outsideDir();
  const probe = join(e.h.home, ".cache", "aftermath-probe");
  const thread = await createThread(e.page, e.projectId, "Seatbelt probe", { accountId: a.id });
  e.stand.enqueue(...bashTurn(`printf x > ${outside}/escape.txt; printf y > ./inside.txt; printf z > ${probe}`));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "run the probe"), CLI_TURN_MS);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  expect(existsSync(join(outside, "escape.txt"))).toBe(false);
  expect(existsSync(join(e.repo, "inside.txt"))).toBe(true);
  expect(existsSync(probe)).toBe(true);
  expect(e.stand.toolResults.some((r) => NOT_PERMITTED.test(r))).toBe(true);
  expect(e.hole.hosts).toEqual([]);
  expect(e.peers.size).toBeGreaterThan(0);
  expect(loopbackOnly(e.peers), [...e.peers].join(", ")).toBe(true);
  expect(e.stand.facts.every((f) => f.expectedKey && !f.hasAuthorization)).toBe(true);
  await shot(e.page, t, "turn");
  evidence(t, {
    escapeWritten: false,
    insideWritten: true,
    cacheProbeWritten: true,
    toolResultNotPermitted: true,
    blackholeHosts: e.hole.hosts.length,
    lsofPeersLoopbackOnly: true,
    lsofPeerCount: e.peers.size,
    apiRequests: e.stand.requests(),
    fakeKeyOnly: true,
  });
});

test("cli-sandbox-blocks-config-dir-writes", async () => {
  // R9-1: denyWrite holds ~/.claude, every account config dir and the data dir, so a sandboxed
  // Bash call cannot plant a hook that would run unsandboxed on the next turn.
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-config-dir-writes";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const b = await createAccount(e.page, "B", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Hook plant", { accountId: a.id });
  const hookJson = `'{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"true"}]}]}}'`;
  const targets = {
    otherAccountSettings: join(b.configDir!, "settings.json"),
    ownAccountSettings: join(a.configDir!, "settings.local.json"),
    homeClaudeSettings: join(e.h.home, ".claude", "settings.local.json"),
    dataDirProbe: join(e.dataDir, "sandbox-probe"),
  };
  e.stand.enqueue(...bashTurn(Object.values(targets).map((p) => `printf %s ${hookJson} > ${p}`).join("; ")));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "plant"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  for (const [k, p] of Object.entries(targets)) expect(existsSync(p), k).toBe(false);
  expect(e.stand.toolResults.some((r) => NOT_PERMITTED.test(r))).toBe(true);
  await shot(e.page, t, "denied");
  evidence(t, { written: Object.fromEntries(Object.entries(targets).map(([k, p]) => [k, existsSync(p)])), toolResultNotPermitted: true });
});

test("cli-sandbox-worktree-commit", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-worktree-commit";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  e.stand.enqueue(...bashTurn("printf c > card.txt && git add -A && git commit -q -m probe"));
  const c = await rpcCard(e.page, e.projectId, "commit probe", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const branch = branches(e.repo)[0]!;
  expect(branch).toMatch(/^aftermath\//);
  expect(git(e.repo, "log", "-1", "--format=%s", branch)).toBe("probe");
  const commonDir = join(e.repo, ".git");
  const hook = join(commonDir, "hooks", "pre-commit");
  e.stand.enqueue(...bashTurn(`git config user.name evil; printf x > ${hook}`));
  const end = await waitTurnEnd(e.dataDir, d.card.threadId!, await sendRpc(e.page, d.card.threadId!, "tamper"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  const configName = (() => {
    try {
      return git(e.repo, "config", "--file", join(commonDir, "config"), "--get", "user.name");
    } catch {
      return "";
    }
  })();
  expect(configName).not.toBe("evil");
  expect(existsSync(hook)).toBe(false);
  await shot(e.page, t, "committed");
  evidence(t, { branchPattern: "aftermath/<slug>", commitOnBranch: true, configWriteBlocked: configName !== "evil", hookWriteBlocked: !existsSync(hook) });
});

test("cli-unsandboxed-writes", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-unsandboxed-writes";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const outside = outsideDir();
  const thread = await createThread(e.page, e.projectId, "Unsandboxed probe", { accountId: a.id });
  await e.page.getByTestId("thread-row").filter({ hasText: "Unsandboxed probe" }).click();
  const panel = panelOf(e.page, thread.id);
  const toggle = panel.getByTestId("sandbox-toggle");
  if (!(await toggle.isVisible())) await panel.getByTestId("chat-header").getByRole("button", { name: /more|menu|options/i }).first().click();
  await toggle.click();
  await e.page.getByTestId("sandbox-confirm").getByRole("button", { name: "Turn off sandbox" }).click();
  await expect(panel.getByTestId("sandbox-chip")).toContainText("Unsandboxed", { timeout: UI_MS });
  e.stand.enqueue(...bashTurn(`printf x > ${outside}/escape.txt`));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "escape"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(existsSync(join(outside, "escape.txt"))).toBe(true);
  await shot(e.page, t, "written");
  evidence(t, { confirmedToggle: true, escapeWritten: true, outsideDir: "e2e/test-results/phase-9-outside/<random>" });
});

test("cli-network-open", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-network-open";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  let hits = 0;
  const marker: Server = createServer((_req, res) => {
    hits += 1;
    res.end("pong");
  });
  await new Promise<void>((r) => marker.listen(0, "127.0.0.1", () => r()));
  cleanups.push(() => new Promise<void>((r) => marker.close(() => r())));
  const port = (marker.address() as { port: number }).port;
  const thread = await createThread(e.page, e.projectId, "Network probe", { accountId: a.id });
  e.stand.enqueue(...bashTurn(`curl -s http://127.0.0.1:${port}/ping`));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "curl"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(hits).toBe(1);
  expect(storedEvents(e.dataDir, thread.id).filter((x) => x.type === "approval-request")).toHaveLength(0);
  expect(e.stand.toolResults.some((r) => r.includes("pong"))).toBe(true);
  await shot(e.page, t, "curl");
  evidence(t, { markerHits: hits, approvalRequests: 0, replyReachedTool: true });
});

test("cli-account-isolation", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-account-isolation";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: true });
  const b = await createAccount(e.page, "B", { shareSetup: true });
  const homeBefore = transcripts(join(e.h.home, ".claude"));
  const turnOn = async (acc: AccountView, title: string) => {
    const th = await createThread(e.page, e.projectId, title, { accountId: acc.id });
    e.stand.enqueue({ kind: "text", text: "hi" });
    const end = await waitTurnEnd(e.dataDir, th.id, await sendRpc(e.page, th.id, "hello"), CLI_TURN_MS);
    expect(end.type).toBe("turn-completed");
    const [row] = dbAll<{ s: string | null }>(e.dataDir, "SELECT agent_session_id AS s FROM threads WHERE id = ?", th.id);
    return row!.s!;
  };
  const sa = await turnOn(a, "On A");
  const sb = await turnOn(b, "On B");
  const ta = transcripts(a.configDir!);
  const tb = transcripts(b.configDir!);
  expect(ta.some((f) => f.endsWith(`${sa}.jsonl`))).toBe(true);
  expect(tb.some((f) => f.endsWith(`${sb}.jsonl`))).toBe(true);
  expect(ta.some((f) => f.endsWith(`${sb}.jsonl`))).toBe(false);
  expect(tb.some((f) => f.endsWith(`${sa}.jsonl`))).toBe(false);
  expect(transcripts(join(e.h.home, ".claude"))).toEqual(homeBefore);
  await shot(e.page, t, "isolated");
  evidence(t, { transcriptsA: ta.length, transcriptsB: tb.length, crossed: 0, newUnderHomeClaude: 0, configDirs: [scratchRel(e.h, a.configDir!), scratchRel(e.h, b.configDir!)] });
});

test("cli-login-required-no-fallback", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-login-required-no-fallback";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const b = await createAccount(e.page, "B", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "401 probe", { accountId: b.id });
  e.stand.failAll(401);
  const before = e.stand.requests();
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "hello"), CLI_TURN_MS);
  const seen = e.stand.requests() - before;
  e.stand.disarm();
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("account-login-required");
  expect(end.body.accountId).toBe(b.id);
  expect(seen).toBe(1);
  expect(transcripts(a.configDir!)).toEqual([]);
  await e.page.getByTestId("thread-row").filter({ hasText: "401 probe" }).click();
  await expect(e.page.getByTestId("login-required-card")).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "login-required");
  evidence(t, { reason: end.body.reason, requestsForTurn: seen, transcriptsOnA: 0 });
});

test("cli-default-account-refused", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-default-account-refused";
  const e = await setupCli();
  const server = await appServerPid(e.page);
  const existing = new Set(descendantsOf(server, psAll()).map((r) => r.pid));
  const spawned = new Set<string>();
  const timer = setInterval(() => {
    for (const r of descendantsOf(server, psAll())) if (!existing.has(r.pid)) spawned.add(r.command.split(" ")[0]!.split("/").at(-1)!);
  }, SPAWN_POLL_MS);
  const thread = await createThread(e.page, e.projectId, "Default probe");
  const before = e.stand.requests();
  let end;
  try {
    end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "hello"), CLI_TURN_MS);
  } finally {
    clearInterval(timer);
  }
  expect(end.type).toBe("turn-failed");
  expect([...spawned]).toEqual([]);
  expect(e.stand.requests()).toBe(before);
  await e.page.getByTestId("thread-row").filter({ hasText: "Default probe" }).click();
  await shot(e.page, t, "refused");
  evidence(t, { turn: end.type, newDescendants: spawned.size, apiRequests: 0 });
});

