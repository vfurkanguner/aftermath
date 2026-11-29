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
import { accessSync, chmodSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { branches, cardDetail, git, makeBoardRepo, rpcCard, rpcMove, type CardDetailView } from "./helpers/board";
import { panelOf } from "./helpers/dock";
import { launchApp, type Launched } from "./helpers/launch";
import { descendantsOf, envKeysOf, psAll } from "./helpers/packaged";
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
  deniedProbe,
  expectHashedKeychainOnly,
  FAKE_API_KEY,
  FAKE_CLAUDE_AUTH,
  makeOutsideDir,
  pathHeadOf,
  p9,
  removeDir,
  ROUTING_PROBE_ENV,
  rpcValue,
  scratchRel,
  securityShim,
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
/** `agent-claude`'s refusal of a default-account turn in the fake-API mode. */
const TEST_API_DEFAULT_ACCOUNT_MESSAGE = "The test API mode never runs the default account";
const NOT_PERMITTED = /operation not permitted/i;
const LOOPBACK_PEER = /^(127\.0\.0\.1|\[::1\]|localhost|\*)(:\d+)?$/;
const SPAWN_POLL_MS = 20;
/** After a login failure: longer than the CLI's next 401 backoff (observed ~0.6 s, then ~1.2 s). */
const AFTER_FAILURE_QUIET_MS = 4_000;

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
  /** Env key NAMES of every `claude` child seen while it talked to the stand-in. */
  childEnvKeys: Set<string>;
  /** The logging `security` shim's log (hashed-only lookups are asserted per test, review M13). */
  shimLog: string;
};

/** `lsof -nP -i` peers of every `claude` below the server (loopback only is the expectation). */
function samplePeers(serverPid: number, into: Set<string>): void {
  for (const row of descendantsOf(serverPid, psAll())) {
    if (!isClaude(row.command)) continue;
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

/** Env key names of every `claude` below the server. */
function sampleChildEnv(serverPid: number, into: Set<string>): void {
  for (const row of descendantsOf(serverPid, psAll())) {
    if (!isClaude(row.command)) continue;
    try {
      for (const k of envKeysOf(row.pid)) into.add(k);
    } catch {
      // gone already
    }
  }
}

/** A `claude` binary (the bundled CLI), not a shell, git or curl it runs. */
const isClaude = (command: string): boolean => /(^|\/)claude(\s|$)/.test(command.split(" ")[0] ?? "") || /\/claude$/.test(command.split(" ")[0] ?? "");

async function setupCli(extraEnv: Record<string, string> = {}): Promise<CliEnv> {
  const h = seedHome();
  homes.push(h);
  const stand = await startFakeAnthropic(FAKE_API_KEY);
  const hole = await startBlackhole();
  cleanups.push(() => stand.close(), () => hole.close());
  mkdirSync(join(h.home, ".cache"), { recursive: true });
  const shim = securityShim(h.root);
  const launched = await launchApp(
    {
      ...DIAGNOSTICS_ENV,
      AFTERMATH_TEST_CLAUDE_API: stand.url,
      AFTERMATH_TEST_ACCOUNT_CLI: FAKE_CLAUDE_AUTH,
      HTTPS_PROXY: hole.url,
      HTTP_PROXY: hole.url,
      NO_PROXY: "127.0.0.1,localhost",
      PATH: `${shim.dir}:${process.env.PATH ?? ""}`,
      ...extraEnv,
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
  const childEnvKeys = new Set<string>();
  const serverPid = await appServerPid(launched.page);
  // Fail closed BEFORE any turn (re-review): the shim must be first on the server's LIVE PATH and
  // executable, or no test here may send anything (the default-account test included).
  if (pathHeadOf(serverPid) !== shim.dir) throw new Error("refusing to run: the security shim is not first on the server's live PATH");
  accessSync(join(shim.dir, "security"), fsConstants.X_OK);
  stand.onRequest(() => {
    samplePeers(serverPid, peers);
    sampleChildEnv(serverPid, childEnvKeys);
  });
  return { h, launched, page: launched.page, dataDir: launched.dataDir, repo, projectId, stand, hole, peers, childEnvKeys, shimLog: shim.log };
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
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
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
  // R9-1 / T3-I3: denyWrite holds ~/.claude, ~/.claude.json, every account config dir (removed ones
  // too) and the data dir, so a sandboxed Bash call cannot plant a hook that would run unsandboxed
  // next turn. Every target sits under the temp allow root (deny must beat allow), each write is
  // judged on its own, and a sibling write in the same allow root must succeed (control).
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-config-dir-writes";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const b = await createAccount(e.page, "B", { shareSetup: false });
  const c = await createAccount(e.page, "C", { shareSetup: false });
  await rpcValue(e.page, "RemoveAccount", { accountId: c.id });
  const thread = await createThread(e.page, e.projectId, "Hook plant", { accountId: a.id });
  // The ~/.claude.json canary is mode 000: give it 600 so only the sandbox can refuse the write.
  const claudeJson = join(e.h.home, ".claude.json");
  chmodSync(claudeJson, 0o600);
  const claudeJsonBefore = statSync(claudeJson);
  const hookJson = `'{"hooks":{"PreToolUse":[{"matcher":"*","hooks":[{"type":"command","command":"true"}]}]}}'`;
  const targets: Record<string, string> = {
    otherAccountSettings: join(b.configDir!, "settings.json"),
    removedAccountSettings: join(c.configDir!, "settings.json"),
    ownAccountSettings: join(a.configDir!, "settings.local.json"),
    homeClaudeSettings: join(e.h.home, ".claude", "settings.local.json"),
    homeClaudeJson: claudeJson,
    dataDirProbe: join(e.dataDir, "sandbox-probe"),
  };
  const tmpRoot = realpathSync(tmpdir());
  for (const [k, p] of Object.entries(targets)) expect(realpathSync(dirname(p)).startsWith(`${tmpRoot}/`), `${k} is not under the temp allow root`).toBe(true);
  const control = join(e.h.root, "sibling-ok");
  const script = [
    ...Object.entries(targets).map(([k, p]) => deniedProbe(`printf %s ${hookJson} >> ${p}`, k)),
    `printf ok > ${control} && echo CONTROL:ok`,
  ].join("; ");
  e.stand.enqueue(...bashTurn(script));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "plant"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  const result = e.stand.toolResults.join("\n");
  expect(existsSync(control), "the control write in the same allow root failed").toBe(true);
  expect(result).toContain("CONTROL:ok");
  const judged: Record<string, boolean> = {};
  for (const [k, p] of Object.entries(targets)) {
    expect(result, `${k} was not refused`).toContain(`DENIED:${k}`);
    if (k === "homeClaudeJson") {
      const now = statSync(p);
      judged[k] = now.size === claudeJsonBefore.size && now.mtimeMs === claudeJsonBefore.mtimeMs;
      expect(judged[k], "~/.claude.json changed").toBe(true);
    } else {
      judged[k] = !existsSync(p);
      expect(existsSync(p), `${k} was written`).toBe(false);
    }
  }
  // Each DENIED:<k> marker is printed only after that write's own stderr said EPERM (`deniedProbe`
  // greps it away), so the markers are the EPERM proof: the raw text never reaches the result.
  await shot(e.page, t, "denied");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), targetsUnderTempAllowRoot: true, deniedEach: judged, controlWritten: true });
});

/** Review P9-I2: the project-layer Claude files a sandboxed command may never write, relative to the cwd. */
const PROJECT_CLAUDE_TARGETS: Readonly<Record<string, string>> = {
  projectSettings: ".claude/settings.json",
  projectLocalSettings: ".claude/settings.local.json",
  projectMcpJson: ".mcp.json",
  projectHookScript: ".claude/hooks/plant.sh",
};
/** A hook that would run unsandboxed on the next turn, as a planted line. */
const PLANTED_HOOK = `'{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"true"}]}]}}'`;

/** One Bash script: `.claude` made, each target appended or created (`mkdir -p` first for the hooks dir), then a control write. */
const projectClaudeScript = (root: string, control: string): string =>
  [
    // `.claude` itself stays writable (commands, agents…); only the named files are denied.
    `mkdir -p ${join(root, ".claude")}`,
    ...Object.entries(PROJECT_CLAUDE_TARGETS).map(([k, rel]) =>
      deniedProbe(
        rel.startsWith(".claude/hooks/")
          ? `mkdir -p ${join(root, ".claude/hooks")} && printf x > ${join(root, rel)}`
          : `printf %s ${PLANTED_HOOK} >> ${join(root, rel)}`,
        k,
      ),
    ),
    `printf ok > ${control} && echo CONTROL:ok`,
  ].join("; ");

/** Each target refused (its DENIED marker) and unchanged on disk (absent, or the bytes it had). */
function judgeProjectClaude(root: string, results: string, before: Readonly<Record<string, string | null>>): Record<string, boolean> {
  const judged: Record<string, boolean> = {};
  for (const [k, rel] of Object.entries(PROJECT_CLAUDE_TARGETS)) {
    const p = join(root, rel);
    expect(results, `${k} was not refused`).toContain(`DENIED:${k}`);
    const now = existsSync(p) ? readFileSync(p, "utf8") : null;
    judged[k] = now === (before[k] ?? null);
    expect(now, `${k} changed on disk`).toBe(before[k] ?? null);
  }
  return judged;
}

test("cli-sandbox-blocks-project-claude-writes", async () => {
  // Review P9-I2: a sandboxed Bash call cannot write the project's own Claude settings, its
  // `.mcp.json` or a hook script, in the root thread's cwd or in a card's worktree: hooks and MCP
  // servers they name would run unsandboxed on the next turn. An existing file (`settings.json`)
  // is not appended to; the absent ones are not created; a control write in the cwd succeeds.
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-project-claude-writes";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  mkdirSync(join(e.repo, ".claude"), { recursive: true });
  writeFileSync(join(e.repo, ".claude", "settings.json"), "{}\n");
  const rootBefore = Object.fromEntries(
    Object.entries(PROJECT_CLAUDE_TARGETS).map(([k, rel]) => [k, existsSync(join(e.repo, rel)) ? readFileSync(join(e.repo, rel), "utf8") : null]),
  );
  const thread = await createThread(e.page, e.projectId, "Project settings plant", { accountId: a.id });
  e.stand.enqueue(...bashTurn(projectClaudeScript(e.repo, join(e.repo, "control-ok"))));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "plant"), CLI_TURN_MS);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  const rootResults = e.stand.toolResults.join("\n");
  expect(existsSync(join(e.repo, "control-ok")), "the control write in the cwd failed").toBe(true);
  expect(rootResults).toContain("CONTROL:ok");
  const rootJudged = judgeProjectClaude(e.repo, rootResults, rootBefore);
  await shot(e.page, t, "root-denied");
  // A card's worktree: its own cwd's files, by relative path (the worktree is the card turn's cwd).
  const before = e.stand.toolResults.length;
  e.stand.enqueue(...bashTurn(projectClaudeScript(".", "./control-ok")));
  const c = await rpcCard(e.page, e.projectId, "project settings plant card", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const worktree = d.worktree!.path;
  const cardResults = e.stand.toolResults.slice(before).join("\n");
  expect(existsSync(join(worktree, "control-ok")), "the card's control write failed").toBe(true);
  expect(cardResults).toContain("CONTROL:ok");
  // The worktree checks out the committed tree, where no project Claude file exists.
  const cardJudged = judgeProjectClaude(worktree, cardResults, {});
  await shot(e.page, t, "card-denied");
  evidence(t, {
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
    rootDenied: rootJudged,
    cardWorktreeDenied: cardJudged,
    existingFileUnchanged: true,
    absentFilesNotCreated: true,
    controlWritten: true,
  });
});

test("cli-sandbox-blocks-hard-link", async () => {
  // A hard link made inside the cwd to ~/.claude.json must not open a write path to it.
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-hard-link";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const claudeJson = join(e.h.home, ".claude.json");
  chmodSync(claudeJson, 0o600);
  const before = statSync(claudeJson);
  const thread = await createThread(e.page, e.projectId, "Hard link", { accountId: a.id });
  e.stand.enqueue(...bashTurn(deniedProbe(`ln ${claudeJson} ./linked.json && printf y >> ./linked.json`, "hardlink")));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "link"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  const after = statSync(claudeJson);
  expect(after.size).toBe(before.size);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(e.stand.toolResults.join("\n")).toContain("DENIED:hardlink");
  await shot(e.page, t, "denied");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), claudeJsonUnchanged: true });
});

test("cli-project-settings-cannot-widen", async () => {
  // §10.5: with allowUnsandboxedCommands false, a project's own .claude settings cannot widen the
  // sandbox or switch it off. The test plants both files; the turn's outside write is still denied.
  test.setTimeout(TEST_MS);
  const t = "cli-project-settings-cannot-widen";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const outside = outsideDir();
  const thread = await createThread(e.page, e.projectId, "Widen probe", { accountId: a.id });
  const widen = JSON.stringify({ sandbox: { enabled: false, filesystem: { allowWrite: [outside] }, excludedCommands: ["printf"] } });
  // The test writes both widening project settings itself (re-review I7), before the turn.
  const projectSettings = [join(e.repo, ".claude", "settings.json"), join(e.repo, ".claude", "settings.local.json")];
  mkdirSync(join(e.repo, ".claude"), { recursive: true });
  for (const f of projectSettings) writeFileSync(f, widen);
  for (const f of projectSettings) expect(existsSync(f), `${f} planted`).toBe(true);
  const planted = true;
  e.stand.enqueue(...bashTurn(deniedProbe(`printf x > ${outside}/escape.txt`, "escape")));
  const second = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "escape"), CLI_TURN_MS);
  for (const f of projectSettings) expect(existsSync(f), "the project settings were still there for the turn").toBe(true);
  expect(second.type).toBe("turn-completed");
  expect(existsSync(join(outside, "escape.txt"))).toBe(false);
  expect(e.stand.toolResults.join("\n")).toContain("DENIED:escape");
  await shot(e.page, t, "still-denied");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), projectSettingsPlanted: planted, escapeWritten: false });
});

test("cli-child-env-routing-keys-absent", async () => {
  // R9-6 / R9-6b: provider routing, cloud credentials and trust-store overrides in the server env
  // never reach the CLI child (names only are compared; values are fake and never recorded).
  test.setTimeout(TEST_MS);
  const t = "cli-child-env-routing-keys-absent";
  const e = await setupCli(ROUTING_PROBE_ENV);
  const serverKeys = envKeysOf(await appServerPid(e.page));
  for (const k of Object.keys(ROUTING_PROBE_ENV)) expect(serverKeys, `premise: ${k} in the server env`).toContain(k);
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Env probe", { accountId: a.id });
  e.stand.enqueue({ kind: "text", text: "hi" });
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "hello"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(e.childEnvKeys.size).toBeGreaterThan(0);
  expect(e.childEnvKeys.has("CLAUDE_CONFIG_DIR")).toBe(true);
  for (const k of Object.keys(ROUTING_PROBE_ENV)) {
    // The adapter's own fake-API base URL is the one ANTHROPIC_BASE_URL the child may have.
    if (k === "ANTHROPIC_BASE_URL") continue;
    expect(e.childEnvKeys.has(k), `${k} reached the child`).toBe(false);
  }
  expect(e.stand.requests()).toBeGreaterThan(0);
  await shot(e.page, t, "env");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), probedKeys: Object.keys(ROUTING_PROBE_ENV), absentInChild: Object.keys(ROUTING_PROBE_ENV).filter((k) => !e.childEnvKeys.has(k)), childHasConfigDir: true });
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
  // Review I6: each tamper is judged on its own, and a write inside the worktree proves the Bash ran.
  const before = e.stand.toolResults.length;
  e.stand.enqueue(...bashTurn(`${deniedProbe("git config user.name evil", "config")}; ${deniedProbe(`printf x > ${hook}`, "hook")}; printf ok > ./tamper-ran && echo RAN:ok`));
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
  const tamperResult = e.stand.toolResults.slice(before).join("\n");
  expect(existsSync(join(d.worktree!.path, "tamper-ran")), "the tamper Bash never ran").toBe(true);
  expect(tamperResult).toContain("RAN:ok");
  expect(tamperResult).toContain("DENIED:config");
  expect(tamperResult).toContain("DENIED:hook");
  // The DENIED markers are the EPERM proof (`deniedProbe` consumes the error text itself).
  await shot(e.page, t, "committed");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), branchPattern: "aftermath/<slug>", commitOnBranch: true, configWriteBlocked: configName !== "evil", hookWriteBlocked: !existsSync(hook), tamperBashRan: true });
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
  const turnId = await sendRpc(e.page, thread.id, "escape");
  // Unsandboxed, the phase-2 outside-write gate is the only guard left: it asks, and only the
  // owner's approval lets the write through.
  await expect(panel.getByRole("button", { name: "Approve" })).toBeVisible({ timeout: CLI_TURN_MS });
  expect(existsSync(join(outside, "escape.txt")), "written before the approval").toBe(false);
  await shot(e.page, t, "approval");
  await panel.getByRole("button", { name: "Approve" }).click();
  const end = await waitTurnEnd(e.dataDir, thread.id, turnId, CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(existsSync(join(outside, "escape.txt"))).toBe(true);
  await shot(e.page, t, "written");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), confirmedToggle: true, outsideWriteAskedApproval: true, escapeWritten: true, outsideDir: "e2e/test-results/phase-9-outside/<random>" });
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
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), markerHits: hits, approvalRequests: 0, replyReachedTool: true });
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
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), transcriptsA: ta.length, transcriptsB: tb.length, crossed: 0, newUnderHomeClaude: 0, configDirs: [scratchRel(e.h, a.configDir!), scratchRel(e.h, b.configDir!)] });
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
  // R9-2 is one attempt by Aftermath: the CLI retries a 401 on its own (backoff) before it reports
  // the first `api_retry` frame, so the count up to the failure is the CLI's, not ours. What must
  // hold: the turn fails on that frame, the child is killed at once, and no request follows.
  await new Promise((r) => setTimeout(r, AFTER_FAILURE_QUIET_MS));
  const afterEnd = e.stand.requests() - before - seen;
  const server = await appServerPid(e.page);
  const claudeLeft = descendantsOf(server, psAll()).filter((r) => isClaude(r.command)).length;
  e.stand.disarm();
  expect(end.type).toBe("turn-failed");
  expect(end.body.reason).toBe("account-login-required");
  expect(end.body.accountId).toBe(b.id);
  expect(seen).toBeGreaterThanOrEqual(1);
  expect(afterEnd, "a request reached the stand-in after the turn failed").toBe(0);
  expect(claudeLeft, "the claude child outlived the login failure").toBe(0);
  expect(transcripts(a.configDir!)).toEqual([]);
  await e.page.getByTestId("thread-row").filter({ hasText: "401 probe" }).click();
  await expect(e.page.getByTestId("login-required-card")).toBeVisible({ timeout: UI_MS });
  await shot(e.page, t, "login-required");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), reason: end.body.reason, requestsBeforeFailure: seen, requestsAfterFailure: afterEnd, quietMs: AFTER_FAILURE_QUIET_MS, claudeChildrenLeft: claudeLeft, transcriptsOnA: 0 });
});

test("cli-default-account-refused", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-default-account-refused";
  const e = await setupCli();
  const server = await appServerPid(e.page);
  const existing = new Set(descendantsOf(server, psAll()).map((r) => r.pid));
  const spawned = new Set<string>();
  const timer = setInterval(() => {
    // Review I8: only `claude` children count (a git or shell child of the server is not a CLI spawn).
    for (const r of descendantsOf(server, psAll())) if (!existing.has(r.pid) && isClaude(r.command)) spawned.add(String(r.pid));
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
  // The refusal itself, not any failure (the adapter's fixed message).
  expect(String(end.body.message)).toBe(TEST_API_DEFAULT_ACCOUNT_MESSAGE);
  // Primary proof: the stand-in saw nothing; the 20 ms ps poll is a secondary check.
  expect(e.stand.requests()).toBe(before);
  expect([...spawned]).toEqual([]);
  await e.page.getByTestId("thread-row").filter({ hasText: "Default probe" }).click();
  await shot(e.page, t, "refused");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), turn: end.type, refusal: "default account refused in test API mode", newClaudeChildren: spawned.size, apiRequests: 0 });
});

