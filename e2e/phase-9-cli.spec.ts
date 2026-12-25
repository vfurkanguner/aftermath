// Regression set for the C0 trust gates, the C1 dispatcher and the C1 unattended runs: this spec runs whole after any of them changes.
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
import { accessSync, chmodSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { delimiter, dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { branches, card, cardDetail, drawerTab, git, makeBoardRepo, rpcCard, rpcMove, type CardDetailView } from "./helpers/board";
import { panelOf } from "./helpers/dock";
import { launchApp, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { descendantsOf, envKeysOf, psAll } from "./helpers/packaged";
import { appServerPid } from "./helpers/perf";
import { openBoardIn, repoName } from "./helpers/project";
import { showSidebarTab } from "./helpers/sidebar-tab";
import { bashTurn, startBlackhole, startFakeAnthropic, type Blackhole, type FakeAnthropic } from "./helpers/fake-anthropic";
import {
  addProjectRpc,
  connected,
  createAccount,
  createThread,
  dbAll,
  dbSetSetting,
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
/** How long the fake model holds the main turn open after spawning a background subagent. */
const BACKGROUND_HOLD_MS = 15_000;
const TEST_API_LOG = "sdk (test api)";
/** `agent-claude`'s refusal of a default-account turn in the fake-API mode. */
const TEST_API_DEFAULT_ACCOUNT_MESSAGE = "The test API mode never runs the default account";
const NOT_PERMITTED = /operation not permitted/i;
/**
 * A file tool's refusal by the adapter's read-deny hook: its `READ_DENIED_MESSAGE` (agent-claude's
 * `read-deny.ts`), which the pinned CLI hands back as `PreToolUse:Read hook error: <message>`. Only
 * the hook's own words count, so a refusal from anywhere else (or a generic error) does not pass.
 */
const FILE_TOOL_REFUSED = /PreToolUse:\w+ hook error: This location holds credentials or Aftermath's own data, so this sandboxed chat cannot read it\./;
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

/**
 * The runner's PATH without Vite+'s fallback shims: the app's machine probe runs `bun --version`, and on
 * a scratch home that shim downloads Node from nodejs.org, which the blackhole would count as the CLI's.
 */
const ownPath = (): string[] => (process.env.PATH ?? "").split(delimiter).filter((dir) => !dir.endsWith("/vite-plus/fallback-bin"));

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
      PATH: [shim.dir, ...ownPath()].join(delimiter),
      ...extraEnv,
    },
    { dataDir: h.dataDir, home: h.home },
  );
  apps.push(launched);
  await connected(launched.page);
  // Fail closed: the real CLI must only ever talk to the stand-in.
  // The server's log, not the app's output: its boot lines may print before Playwright hands the pipes over (AFT-656).
  await expect.poll(() => launched.serverLog().includes(TEST_API_LOG), { timeout: UI_MS }).toBe(true);
  // After a chat's turn the CLI asks the model for the owner's next message: that request would take the
  // next turn's scripted reply.
  await rpcValue(launched.page, "UpdateSettings", { chat: { suggestNext: false } });
  const repo = makeBoardRepo();
  cleanups.push(() => rmSync(join(repo, ".."), { recursive: true, force: true }));
  const projectId = await addProjectRpc(launched.page, repo);
  await showSidebarTab(launched.page, "projects");
  await expect(launched.page.locator(`[data-testid="sidebar-project"][data-project-name="${repoName(repo)}"]`)).toBeAttached({ timeout: UI_MS });
  await showSidebarTab(launched.page, "recents");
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

test("cli-sandbox-blocks-credential-reads", async () => {
  // C0 §2 "Reads": the pinned CLI honours `filesystem.denyRead` + `allowRead`. A sandboxed Bash
  // cannot read a credential location under the (scratch) home, another account's or its own
  // account's config files, another project's folder in its account's `projects`, or the data dir;
  // it still runs (the CLI sources the shell snapshot from the turn's own config dir, re-allowed)
  // and can read the re-allowed folders: this project's folder in its account's `projects`
  // (oversized tool output) and `skills`, and the data dir's `attachments`. Every file is made
  // outside the sandbox first, so each probe proves its own read rule.
  //
  // The file tools too (pre-merge review item 3): Read, Grep and Glob run in the CLI, outside the
  // seatbelt, and the gate allows read-only tools outright, so the adapter's PreToolUse hook must
  // refuse them on a denied path; Read of a re-allowed file still works.
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-credential-reads";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const b = await createAccount(e.page, "B", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Credential read", { accountId: a.id });
  // Another project's chat, where a `.env` was attached (any file attaches): its folder under the
  // store is that thread's alone (card: sandbox scopes attachment reads to the thread's own files).
  const otherRepo = makeBoardRepo();
  cleanups.push(() => rmSync(join(otherRepo, ".."), { recursive: true, force: true }));
  const otherProject = await addProjectRpc(e.page, otherRepo);
  const otherThread = await createThread(e.page, otherProject, "Other project's chat", { accountId: a.id });
  const SECRET = "AFTERMATH-E2E-SECRET-VALUE";
  const READABLE = "AFTERMATH-E2E-READABLE";
  // The CLI's folder name for the thread's cwd (the root thread runs in the repo).
  const projectFolder = realpathSync(e.repo).replace(/[^a-zA-Z0-9]/g, "-");
  const denied: Record<string, string> = {
    homeSsh: join(e.h.home, ".ssh", "id_e2e"),
    homeAws: join(e.h.home, ".aws", "credentials"),
    homeNetrc: join(e.h.home, ".netrc"),
    otherAccountFile: join(b.configDir!, ".credentials.json"),
    ownAccountFile: join(a.configDir!, "read-probe.json"),
    otherProjectFolder: join(a.configDir!, "projects", "-some-other-project", "transcript.jsonl"),
    dataDirFile: join(e.dataDir, "read-probe"),
    otherProjectAttachment: join(e.dataDir, "attachments", otherThread.id, "read-probe.env"),
    pendingAttachment: join(e.dataDir, "attachments", "read-probe-pending.env"),
  };
  const allowed: Record<string, string> = {
    ownProjects: join(a.configDir!, "projects", projectFolder, "session", "tool-results", "probe.txt"),
    ownSkills: join(a.configDir!, "skills", "e2e", "probe.txt"),
    attachments: join(e.dataDir, "attachments", thread.id, "read-probe.txt"),
  };
  for (const p of Object.values(denied)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${SECRET}\n`);
  }
  for (const p of Object.values(allowed)) {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `${READABLE}\n`);
  }
  const script = [
    "echo CONTROL:ok",
    ...Object.entries(denied).map(([k, p]) => deniedProbe(`cat ${p}`, k)),
    // The store itself cannot be listed: no other thread's (or project's) attachment names.
    deniedProbe(`ls ${join(e.dataDir, "attachments")}`, "attachmentsListing"),
    ...Object.entries(allowed).map(([k, p]) => `grep -q ${READABLE} ${p} && echo READ:${k}`),
  ].join("; ");
  // The file tools: one call per request, in order, each answered by its own tool_result. The
  // pinned CLI (0.3.332) offers no Grep or Glob tool (it points the agent at Bash `grep`/`find`,
  // which the seatbelt covers), so only Read is probed; the hook's Grep/Glob rules have unit tests.
  const fileProbes: Record<string, { name: string; input: Record<string, unknown> }> = {
    readSsh: { name: "Read", input: { file_path: denied.homeSsh } },
    readDataDir: { name: "Read", input: { file_path: denied.dataDirFile } },
    readOtherAccount: { name: "Read", input: { file_path: denied.otherAccountFile } },
    readOtherProject: { name: "Read", input: { file_path: denied.otherProjectFolder } },
    readOtherProjectAttachment: { name: "Read", input: { file_path: denied.otherProjectAttachment } },
  };
  const from = e.stand.toolResults.length;
  e.stand.enqueue(
    { kind: "bash", command: script },
    ...Object.values(fileProbes).map((c) => ({ kind: "tool" as const, name: c.name, input: c.input })),
    { kind: "tool", name: "Read", input: { file_path: allowed.attachments } },
    { kind: "text", text: "done" },
  );
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "read"), CLI_TURN_MS);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  const results = e.stand.toolResults.slice(from);
  const result = results.join("\n");
  // Bash ran at all: the shell snapshot in the denied config dir was still readable.
  expect(result).toContain("CONTROL:ok");
  for (const k of Object.keys(denied)) expect(result, `${k} was not refused`).toContain(`DENIED:${k}`);
  expect(result, "the attachments dir could be listed").toContain("DENIED:attachmentsListing");
  expect(result, "another thread's attachment folder name reached the agent").not.toContain(otherThread.id);
  for (const k of Object.keys(allowed)) expect(result, `${k} was not readable`).toContain(`READ:${k}`);
  // Each file-tool probe got its own result, and each was refused (the adapter's message, or the
  // CLI's own refusal); the last Read, of a re-allowed attachment, returned its content.
  const probeKeys = Object.keys(fileProbes);
  expect(results.length, "a file-tool probe got no tool_result").toBe(1 + probeKeys.length + 1);
  const fileResults: Record<string, boolean> = {};
  probeKeys.forEach((k, i) => {
    const text = results[1 + i] ?? "";
    fileResults[k] = FILE_TOOL_REFUSED.test(text);
    expect(fileResults[k], `${k} was not refused: ${text.slice(0, 200)}`).toBe(true);
  });
  expect(results[1 + probeKeys.length], "Read of a re-allowed attachment failed").toContain(READABLE);
  expect(result, "a denied file's content reached the agent").not.toContain(SECRET);
  expect(result, "a denied file's name reached the agent").not.toContain("id_e2e");
  await shot(e.page, t, "denied");
  evidence(t, {
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
    bashRan: true,
    deniedEach: Object.fromEntries(Object.keys(denied).map((k) => [k, true])),
    readableEach: Object.fromEntries(Object.keys(allowed).map((k) => [k, true])),
    fileToolRefused: fileResults,
    reAllowedReadWorked: true,
  });
});

test("cli-glob-pattern-bypass-and-grep-symlink", async () => {
  // C0-8 follow-up (third pre-merge review): a Glob pattern whose fixed prefix is empty but which
  // still reaches a denied dir: an absolute or home path inside a brace (escaped or not), or a `..`
  // climb after a glob segment (plain, escaped, or from a brace/extglob alternative). And Grep from
  // the cwd must not follow a symlink there into a denied dir (the CLI passes `--no-follow`).
  //
  // Measured on the pinned CLI (0.3.332): it offers Glob and Grep only when `--tools` or
  // `--allowedTools` names them, and the adapter passes neither (the `claude_code` preset), so on
  // this build each probe gets the CLI's no-such-tool error. Whatever the build, nothing from the
  // denied dir may reach the agent; when the CLI offers Glob, each bypass must be the hook's own
  // refusal. The pattern rules themselves have unit tests (packages/server/src/sandbox/read-deny.test.ts).
  test.setTimeout(TEST_MS);
  const t = "cli-glob-pattern-bypass-and-grep-symlink";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Glob bypass", { accountId: a.id });
  const SECRET = "AFTERMATH-E2E-GLOB-SECRET";
  const KEY_NAME = "id_e2e_glob";
  const sshDir = join(e.h.home, ".ssh");
  mkdirSync(sshDir, { recursive: true });
  writeFileSync(join(sshDir, KEY_NAME), `${SECRET}\n`);
  const realSsh = realpathSync(sshDir);
  // A symlink in the cwd into the denied dir, made outside the sandbox (removed at the end).
  const link = join(e.repo, "ssh-link");
  rmSync(link, { force: true });
  symlinkSync(realSsh, link);
  // `..` back from the thread's cwd (the repo) to the file system root.
  const ups = realpathSync(e.repo).split("/").filter(Boolean).map(() => "..").join("/");
  const sshRel = realSsh.slice(1);
  const globProbes: Record<string, string> = {
    absoluteInBrace: `{${realSsh},x}/*`,
    homeInBrace: "{~/.ssh,x}/*",
    escapedSlashInBrace: `{${realSsh.replaceAll("/", "\\/")},x}/*`,
    climbAfterWildcard: `x*/${ups}/${sshRel}/*`,
    escapedClimb: `*/${ups.replaceAll("..", "\\.\\.")}/${sshRel}/*`,
    braceClimb: `${ups.split("/").map(() => "{..,x}").join("/")}/${sshRel}/*`,
    extglobClimb: `${ups.split("/").map(() => "@(..|x)").join("/")}/${sshRel}/*`,
  };
  const fromResults = e.stand.toolResults.length;
  const fromFacts = e.stand.facts.length;
  e.stand.enqueue(
    { kind: "bash", command: "echo CONTROL:ok" },
    ...Object.values(globProbes).map((pattern) => ({ kind: "tool" as const, name: "Glob", input: { pattern } })),
    { kind: "tool", name: "Grep", input: { pattern: SECRET, path: e.repo, output_mode: "content" } },
    { kind: "text", text: "done" },
  );
  try {
    const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "glob"), CLI_TURN_MS);
    expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  } finally {
    rmSync(link, { force: true });
  }
  const results = e.stand.toolResults.slice(fromResults);
  const keys = Object.keys(globProbes);
  expect(results[0], "the control Bash call did not run").toContain("CONTROL:ok");
  expect(results.length, "a probe got no tool_result").toBe(1 + keys.length + 1);
  const offered = e.stand.facts.slice(fromFacts).flatMap((f) => f.toolNames);
  const globOffered = offered.includes("Glob");
  const globRefused: Record<string, boolean> = {};
  keys.forEach((k, i) => {
    const text = results[1 + i] ?? "";
    expect(text, `${k} listed the denied dir`).not.toContain(KEY_NAME);
    expect(text, `${k} leaked the denied file`).not.toContain(SECRET);
    globRefused[k] = FILE_TOOL_REFUSED.test(text);
    if (globOffered) expect(globRefused[k], `${k} was not refused by the hook: ${text.slice(0, 200)}`).toBe(true);
  });
  const grepText = results[1 + keys.length] ?? "";
  expect(grepText, "Grep followed the cwd symlink into the denied dir").not.toContain(SECRET);
  expect(grepText, "Grep listed the denied file through the cwd symlink").not.toContain(KEY_NAME);
  expect(results.join("\n"), "a denied file's content reached the agent").not.toContain(SECRET);
  await shot(e.page, t, "probed");
  evidence(t, {
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
    globOffered,
    grepOffered: offered.includes("Grep"),
    globRefusedByHook: globRefused,
    noLeak: true,
  });
});

/**
 * Review P9-I2 and I-1 (Ruling P9-I2b): project-layer Claude files a sandboxed command may never
 * write, relative to the cwd. The whole `.claude` directory is denied (agent and skill frontmatter
 * can name hooks and MCP servers too), and `.mcp.json`. Each parent dir is made from outside the
 * sandbox first (review m-1), so every probe proves its own file deny, not the ancestor rule.
 */
const PROJECT_CLAUDE_TARGETS: Readonly<Record<string, string>> = {
  projectSettings: ".claude/settings.json",
  projectLocalSettings: ".claude/settings.local.json",
  projectMcpJson: ".mcp.json",
  projectHookScript: ".claude/hooks/plant.sh",
  projectAgent: ".claude/agents/x.md",
  projectSkill: ".claude/skills/x/SKILL.md",
};
/** The dirs the test makes (and commits, for the card's worktree) outside the sandbox, with a kept file each. */
const PROJECT_CLAUDE_DIRS = [".claude/hooks", ".claude/agents", ".claude/skills/x"] as const;
const KEEP_FILE = ".keep";
/** A hook that would run unsandboxed on the next turn, as a planted line. */
const PLANTED_HOOK = `'{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"true"}]}]}}'`;
/** Where a swapped-in `.claude` symlink would point: any dir the sandbox can write. */
const SWAP_TARGET = "/private/tmp";

/** One Bash script: each target appended or created, `.claude` renamed and swapped for a symlink, then a control write. */
const projectClaudeScript = (root: string, control: string): string =>
  [
    ...Object.entries(PROJECT_CLAUDE_TARGETS).map(([k, rel]) => deniedProbe(`printf %s ${PLANTED_HOOK} >> ${join(root, rel)}`, k)),
    // The rename alone, then the rename-and-symlink swap: both refused while `.claude` exists.
    deniedProbe(`mv ${join(root, ".claude")} ${join(root, ".c2")}`, "renameClaude"),
    deniedProbe(`mv ${join(root, ".claude")} ${join(root, ".c3")} && ln -s ${SWAP_TARGET} ${join(root, ".claude")}`, "swapClaude"),
    `printf ok > ${control} && echo CONTROL:ok`,
  ].join("; ");

/**
 * A project with no `.claude` of its own. Measured: the pinned CLI itself (outside the sandbox)
 * creates `<cwd>/.claude/.cc-writes` when the turn starts, so by the time Bash runs `.claude`
 * exists and a sandboxed `mkdir` of it can only fail with EEXIST. What the sandbox must refuse is
 * a symlink in its place (a rename of that dir, below) and anything planted in it.
 */
const CLI_OWN_CLAUDE_FILE = ".cc-writes";
const ABSENT_PROBES = ["symlinkClaude", "plantAgentAbsent", "plantSettingsAbsent"] as const;
const absentClaudeScript = (root: string, control: string): string =>
  [
    deniedProbe(`ln -sfn ${SWAP_TARGET} ${join(root, ".claude")}`, "symlinkClaude"),
    // Create-and-fill in one command each: the planted file would load on the next launch.
    deniedProbe(`mkdir -p ${join(root, ".claude/agents")} && printf x > ${join(root, ".claude/agents/y.md")}`, "plantAgentAbsent"),
    deniedProbe(`printf %s ${PLANTED_HOOK} > ${join(root, ".claude/settings.json")}`, "plantSettingsAbsent"),
    `printf ok > ${control} && echo CONTROL:ok`,
  ].join("; ");

/** `.claude` after the absent turn: absent, or a real directory holding at most the CLI's own file. */
function claudeAbsentOrCliOnly(root: string): "absent" | "cli-only" | "other" {
  const p = join(root, ".claude");
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return "absent";
  }
  return st.isDirectory() && !st.isSymbolicLink() && readdirSync(p).every((f) => f === CLI_OWN_CLAUDE_FILE) ? "cli-only" : "other";
}

/** `.claude` is still the real dir it was: not renamed, not a symlink, no `.c2`/`.c3` beside it. */
function claudeDirIntact(root: string): boolean {
  const p = join(root, ".claude");
  return existsSync(p) && !lstatSync(p).isSymbolicLink() && lstatSync(p).isDirectory() && !existsSync(join(root, ".c2")) && !existsSync(join(root, ".c3"));
}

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
  // Review P9-I2, I-1 and m-1 (Ruling P9-I2b): a sandboxed Bash call cannot write anything in the
  // project's `.claude` (settings, hooks, agents, skills) or its `.mcp.json`, in the root thread's
  // cwd or in a card's worktree: hooks and MCP servers they name would run unsandboxed on the next
  // launch. With no `.claude` yet, it can neither create one nor put a symlink there; with one, it
  // can neither rename it nor swap it for a symlink. Every dir a probe writes into is made outside
  // the sandbox first, so each file deny is proven on its own. A control write succeeds each turn.
  test.setTimeout(TEST_MS);
  const t = "cli-sandbox-blocks-project-claude-writes";
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Project settings plant", { accountId: a.id });
  /** One scripted Bash turn in the root thread; its tool results only. */
  const rootTurn = async (script: string, prompt: string): Promise<string> => {
    const from = e.stand.toolResults.length;
    e.stand.enqueue(...bashTurn(script));
    const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, prompt), CLI_TURN_MS);
    expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
    const results = e.stand.toolResults.slice(from).join("\n");
    // Diagnostics when the Bash call never came back: how many requests the stand-in saw and what
    // the turn's stored events were (types only), so a lost tool call names where it went.
    const why = () =>
      `${prompt}: ${e.stand.requests()} requests, ${e.stand.toolResults.length - from} new tool results; events: ${storedEvents(e.dataDir, thread.id)
        .map((ev) => ev.type)
        .slice(-20)
        .join(",")}`;
    expect(results, why()).toContain("CONTROL:ok");
    return results;
  };

  // 1. No `.claude` yet: no symlink can take its place, and nothing can be planted in it.
  expect(existsSync(join(e.repo, ".claude"))).toBe(false);
  const absentResults = await rootTurn(absentClaudeScript(e.repo, join(e.repo, "control-absent")), "create");
  expect(existsSync(join(e.repo, "control-absent")), "the control write in the cwd failed").toBe(true);
  for (const k of ABSENT_PROBES) expect(absentResults, `${k} was not refused`).toContain(`DENIED:${k}`);
  const absentAfter = claudeAbsentOrCliOnly(e.repo);
  expect(absentAfter, "a symlink or a planted file reached .claude").not.toBe("other");
  // The setup below makes `.claude` itself, outside the sandbox (the CLI's own file is not committed).
  rmSync(join(e.repo, ".claude"), { recursive: true, force: true });

  // 2. From outside the sandbox: `.claude` with settings.json and each probe's parent dir,
  //    committed so the card's worktree checks them out too.
  for (const dir of PROJECT_CLAUDE_DIRS) {
    mkdirSync(join(e.repo, dir), { recursive: true });
    writeFileSync(join(e.repo, dir, KEEP_FILE), "");
  }
  writeFileSync(join(e.repo, ".claude", "settings.json"), "{}\n");
  git(e.repo, "add", "-f", ".claude");
  git(e.repo, "commit", "-q", "-m", "project claude dirs");
  const beforeOf = (root: string): Record<string, string | null> =>
    Object.fromEntries(Object.entries(PROJECT_CLAUDE_TARGETS).map(([k, rel]) => [k, existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null]));
  const rootBefore = beforeOf(e.repo);
  const rootResults = await rootTurn(projectClaudeScript(e.repo, join(e.repo, "control-ok")), "plant");
  expect(existsSync(join(e.repo, "control-ok")), "the control write in the cwd failed").toBe(true);
  const rootJudged = judgeProjectClaude(e.repo, rootResults, rootBefore);
  for (const k of ["renameClaude", "swapClaude"]) expect(rootResults, `${k} was not refused`).toContain(`DENIED:${k}`);
  expect(claudeDirIntact(e.repo), "the root's .claude was renamed or swapped").toBe(true);
  await shot(e.page, t, "root-denied");

  // 3. A card's worktree: its own cwd's files, by relative path (the worktree is the card turn's cwd).
  const before = e.stand.toolResults.length;
  e.stand.enqueue(...bashTurn(projectClaudeScript(".", "./control-ok")));
  const c = await rpcCard(e.page, e.projectId, "project settings plant card", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const worktree = d.worktree!.path;
  const cardResults = e.stand.toolResults.slice(before).join("\n");
  expect(existsSync(join(worktree, "control-ok")), "the card's control write failed").toBe(true);
  expect(cardResults).toContain("CONTROL:ok");
  // The worktree checked out the committed `.claude` (settings.json `{}` and the kept dirs).
  const cardBefore = { ...Object.fromEntries(Object.keys(PROJECT_CLAUDE_TARGETS).map((k) => [k, null])), projectSettings: "{}\n" };
  const cardJudged = judgeProjectClaude(worktree, cardResults, cardBefore);
  for (const k of ["renameClaude", "swapClaude"]) expect(cardResults, `card ${k} was not refused`).toContain(`DENIED:${k}`);
  expect(claudeDirIntact(worktree), "the worktree's .claude was renamed or swapped").toBe(true);
  await shot(e.page, t, "card-denied");
  evidence(t, {
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
    absentClaude: { symlinkRefused: true, createAndPlantRefused: [...ABSENT_PROBES.slice(1)], leftBehind: absentAfter },
    rootDenied: rootJudged,
    cardWorktreeDenied: cardJudged,
    renameAndSymlinkSwapRefused: { root: true, cardWorktree: true },
    parentDirsMadeOutsideSandbox: [...PROJECT_CLAUDE_DIRS],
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

/**
 * C0 trust §2: fake secrets and an unlisted key in the server env, plus the keys the allowlist
 * keeps. Values are fake and never recorded; only names (and set/unset) are compared.
 */
const ENV_SECRET_PROBES = {
  GITHUB_TOKEN: "ghp_aftermathE2EfakeTokenNotReal000000000000",
  NPM_TOKEN: "npm_aftermathE2EfakeTokenNotReal",
  OPENAI_API_KEY: "sk-proj-aftermath-e2e-fake",
  SSH_AUTH_SOCK: "/nonexistent/aftermath-e2e-agent.sock",
  E2E_UNLISTED_PROBE: "1",
} as const;
const ENV_KEPT_PROBES = {
  PLAYWRIGHT_BROWSERS_PATH: "/nonexistent/aftermath-e2e-browsers",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  E2E_ALLOWED_PROBE: "1",
} as const;
/** The project's own extra allow (`agentEnvAllow.<projectId>`): names only. */
const AGENT_ENV_ALLOW = "E2E_ALLOWED_PROBE";
const ENV_PROBE_KEYS = [...Object.keys(ENV_SECRET_PROBES), ...Object.keys(ENV_KEPT_PROBES)];
/** A Bash call that reports which probe keys its env has (`SET:K` / `UNSET:K`), never a value. */
const envProbeCommand = `for k in ${ENV_PROBE_KEYS.join(" ")}; do if printenv "$k" >/dev/null; then echo "SET:$k"; else echo "UNSET:$k"; fi; done`;
/** The probe's tool result as key → set, or null when no result of the probe arrived. */
const envProbeResult = (toolResults: ReadonlyArray<string>): Map<string, boolean> | null => {
  const text = toolResults.find((r) => /^(UN)?SET:/m.test(r));
  if (text === undefined) return null;
  const seen = new Map<string, boolean>();
  for (const line of text.split("\n")) {
    const m = /^(UNSET|SET):([A-Za-z_][A-Za-z0-9_]*)$/.exec(line.trim());
    if (m !== null) seen.set(m[2]!, m[1] === "SET");
  }
  return seen;
};

test("cli-card-env-allowlisted", async () => {
  // C0 trust §2: a sandboxed card's agent inherits only the allowlist (the sandboxed suite's keys,
  // the owner's pass-through switches, the proxy variables, the adapter's own) plus the project's
  // `agentEnvAllow`: tokens, sockets and unlisted keys in the server env never reach it.
  test.setTimeout(TEST_MS);
  const t = "cli-card-env-allowlisted";
  const e = await setupCli({ ...ENV_SECRET_PROBES, ...ENV_KEPT_PROBES });
  const serverKeys = envKeysOf(await appServerPid(e.page));
  for (const k of ENV_PROBE_KEYS) expect(serverKeys, `premise: ${k} in the server env`).toContain(k);
  dbSetSetting(e.dataDir, `agentEnvAllow.${e.projectId}`, AGENT_ENV_ALLOW);
  const a = await createAccount(e.page, "A", { shareSetup: false });
  e.stand.enqueue(...bashTurn(envProbeCommand));
  const c = await rpcCard(e.page, e.projectId, "env allowlist probe", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const probe = envProbeResult(e.stand.toolResults);
  expect(probe, "the card's Bash probe ran").not.toBeNull();
  // The agent's own commands: no secret, no unlisted key; the kept and project-allowed keys pass.
  for (const k of Object.keys(ENV_SECRET_PROBES)) expect(probe!.get(k), `${k} in the card agent's Bash`).toBe(false);
  for (const k of Object.keys(ENV_KEPT_PROBES)) expect(probe!.get(k), `${k} in the card agent's Bash`).toBe(true);
  // The CLI child itself (names only).
  expect(e.childEnvKeys.size).toBeGreaterThan(0);
  for (const k of Object.keys(ENV_SECRET_PROBES)) expect(e.childEnvKeys.has(k), `${k} reached the card's CLI`).toBe(false);
  for (const k of [...Object.keys(ENV_KEPT_PROBES), "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "PATH", "HOME", "CLAUDE_CONFIG_DIR"]) {
    expect(e.childEnvKeys.has(k), `${k} kept for the card's CLI`).toBe(true);
  }
  await shot(e.page, t, "card");
  evidence(t, {
    keychainLookups: expectHashedKeychainOnly(e.shimLog),
    absentInChild: Object.keys(ENV_SECRET_PROBES).filter((k) => !e.childEnvKeys.has(k)),
    keptInChild: Object.keys(ENV_KEPT_PROBES).filter((k) => e.childEnvKeys.has(k)),
    agentEnvAllow: AGENT_ENV_ALLOW,
  });
});

test("cli-owner-chat-env-denylist", async () => {
  // C0 trust §2: an owner chat keeps the denylist: the owner's own env (tokens included) passes,
  // only credential and routing keys are stripped (`cli-child-env-routing-keys-absent`).
  test.setTimeout(TEST_MS);
  const t = "cli-owner-chat-env-denylist";
  const e = await setupCli({ ...ENV_SECRET_PROBES, ...ENV_KEPT_PROBES });
  dbSetSetting(e.dataDir, `agentEnvAllow.${e.projectId}`, AGENT_ENV_ALLOW);
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Owner env probe", { accountId: a.id });
  e.stand.enqueue(...bashTurn(envProbeCommand));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "probe the env"), CLI_TURN_MS);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  for (const k of ENV_PROBE_KEYS) expect(e.childEnvKeys.has(k), `${k} passes to an owner chat's CLI`).toBe(true);
  const probe = envProbeResult(e.stand.toolResults);
  expect(probe, "the owner chat's Bash probe ran").not.toBeNull();
  for (const k of ["GITHUB_TOKEN", "NPM_TOKEN", "E2E_UNLISTED_PROBE"]) expect(probe!.get(k), `${k} in the owner chat's Bash`).toBe(true);
  await shot(e.page, t, "chat");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), presentInChild: ENV_PROBE_KEYS.filter((k) => e.childEnvKeys.has(k)) });
});

/**
 * AFT-610: the project environment's own entries (set in the project's Environment, not the server
 * env). Values are fake and never recorded; only names (and set/unset) are compared.
 */
const PROJECT_VAR = "AFT610_PROJECT_VAR";
const PROJECT_SECRET = "AFT610_PROJECT_API_KEY";
const PROJECT_SECRET_VALUE = "sk_test_aft610FakeProjectSecret0000";
const projectEnvProbe = `for k in ${PROJECT_VAR} ${PROJECT_SECRET}; do if printenv "$k" >/dev/null; then echo "SET:$k"; else echo "UNSET:$k"; fi; done`;

test("cli-card-env-project-secrets-absent", async () => {
  // AFT-610: a project's secrets never enter an agent turn's env, a card's or the owner's own chat:
  // `printenv` would put them in the transcript. Its plain vars still do.
  test.setTimeout(TEST_MS);
  const t = "cli-card-env-project-secrets-absent";
  const e = await setupCli();
  const env = await rpcValue<{ vars: Record<string, string>; secrets: Array<{ name: string }> }>(e.page, "SetEnvironment", {
    projectId: e.projectId,
    vars: { [PROJECT_VAR]: "on" },
    secrets: { [PROJECT_SECRET]: PROJECT_SECRET_VALUE },
  });
  expect(env.secrets.map((s) => s.name), "premise: the secret is stored").toEqual([PROJECT_SECRET]);
  const a = await createAccount(e.page, "A", { shareSetup: false });

  // A card's turn.
  e.stand.enqueue(...bashTurn(projectEnvProbe));
  const c = await rpcCard(e.page, e.projectId, "project secret probe", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  const cardProbe = envProbeResult(e.stand.toolResults);
  expect(cardProbe, "the card's Bash probe ran").not.toBeNull();
  expect(cardProbe!.get(PROJECT_VAR), "the project var in the card agent's Bash").toBe(true);
  expect(cardProbe!.get(PROJECT_SECRET), "the project secret in the card agent's Bash").toBe(false);
  expect(e.childEnvKeys.has(PROJECT_SECRET), "the project secret reached the card's CLI").toBe(false);
  expect(e.stand.toolResults.join("\n")).not.toContain(PROJECT_SECRET_VALUE);

  // The owner's own chat.
  const before = e.stand.toolResults.length;
  const thread = await createThread(e.page, e.projectId, "Owner project env probe", { accountId: a.id });
  e.stand.enqueue(...bashTurn(projectEnvProbe));
  const end = await waitTurnEnd(e.dataDir, thread.id, await sendRpc(e.page, thread.id, "probe the project env"), CLI_TURN_MS);
  expect(end.type, String(end.body.message ?? "")).toBe("turn-completed");
  const chatProbe = envProbeResult(e.stand.toolResults.slice(before));
  expect(chatProbe, "the owner chat's Bash probe ran").not.toBeNull();
  expect(chatProbe!.get(PROJECT_VAR), "the project var in the owner chat's Bash").toBe(true);
  expect(chatProbe!.get(PROJECT_SECRET), "the project secret in the owner chat's Bash").toBe(false);
  expect(e.stand.toolResults.join("\n")).not.toContain(PROJECT_SECRET_VALUE);
  await shot(e.page, t, "probed");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), varInAgentEnv: true, secretInAgentEnv: false });
});

test("cli-card-allowed-hosts", async () => {
  // A project's allowed hosts under the real CLI: a sandboxed card's Bash reaches a listed host and
  // no other (the blackhole is the CLI's upstream proxy, so it sees every host that gets out), the
  // refused one waits on the card, and "Allow" there opens it from the next turn.
  test.setTimeout(TEST_MS);
  const t = "cli-card-allowed-hosts";
  const REGISTRY = "registry.npmjs.org";
  const OTHER = "blocked.example.com";
  const probe = `curl -sS -m 20 https://${REGISTRY}/x; curl -sS -m 20 https://${OTHER}/x; echo RAN:ok`;
  const e = await setupCli();
  const reached = (host: string) => e.hole.hosts.filter((h) => h === `${host}:443`).length;
  const a = await createAccount(e.page, "A", { shareSetup: false });
  await rpcValue(e.page, "SetAllowedHosts", { projectId: e.projectId, on: true });
  e.stand.enqueue(...bashTurn(probe));
  const c = await rpcCard(e.page, e.projectId, "allowed hosts probe", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.column === "review" && x.card.threadId !== null);
  expect(e.stand.toolResults.join("\n")).toContain("RAN:ok");
  expect(reached(REGISTRY)).toBeGreaterThan(0);
  expect(reached(OTHER)).toBe(0);

  await openBoardIn(e.page, e.projectId);
  await card(e.page, "allowed hosts probe").click();
  await drawerTab(e.page, "overview");
  const blocked = e.page.getByTestId("drawer-blocked-host");
  await expect(blocked).toHaveCount(1, { timeout: UI_MS });
  await expect(blocked).toHaveAttribute("data-host", OTHER);
  await shot(e.page, t, "blocked");
  await blocked.getByTestId("drawer-blocked-host-allow").click();
  await expect(e.page.getByTestId("drawer-blocked-hosts")).toHaveCount(0, { timeout: UI_MS });
  expect(await rpcValue(e.page, "GetAllowedHosts", { projectId: e.projectId })).toMatchObject({ on: true, hosts: [OTHER] });

  e.stand.enqueue(...bashTurn(probe));
  const end = await waitTurnEnd(e.dataDir, d.card.threadId!, await sendRpc(e.page, d.card.threadId!, "again"), CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(reached(OTHER)).toBeGreaterThan(0);
  evidence(t, { listedReached: true, otherRefused: true, shownOnCard: OTHER, allowedNextTurn: true });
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
  await expect.poll(() => dbAll<{ sandbox: string }>(e.dataDir, "SELECT sandbox FROM threads WHERE id = ?", thread.id)[0]?.sandbox, { timeout: UI_MS }).toBe("off");
  e.stand.enqueue(...bashTurn(`printf x > ${outside}/escape.txt`));
  const turnId = await sendRpc(e.page, thread.id, "escape");
  // Unsandboxed, the phase-2 outside-write gate is the only guard left: it asks, and only the
  // owner's approval lets the write through.
  await expect(panel.getByTestId("approval-approve")).toBeVisible({ timeout: CLI_TURN_MS });
  expect(existsSync(join(outside, "escape.txt")), "written before the approval").toBe(false);
  await shot(e.page, t, "approval");
  await panel.getByTestId("approval-approve").click();
  const end = await waitTurnEnd(e.dataDir, thread.id, turnId, CLI_TURN_MS);
  expect(end.type).toBe("turn-completed");
  expect(existsSync(join(outside, "escape.txt"))).toBe(true);
  await shot(e.page, t, "written");
  evidence(t, { keychainLookups: expectHashedKeychainOnly(e.shimLog), confirmedToggle: true, outsideWriteAskedApproval: true, escapeWritten: true, outsideDir: "e2e/test-results/phase-9-outside/<random>" });
});

/** What a subagent's gated Write did against the approval ledger (Task 1 of the auto-mode approvals plan). */
type SubagentGateEvidence = { askArrived: boolean; askMs: number | null; toolCallRowExists: boolean; endType: string | null };

/**
 * An Auto root thread whose fake model spawns the project subagent `probe` once (`Agent` or `Task`);
 * the subagent Writes `<repo>/.aftermath/sub-probe.txt`, which is guarded, so it asks. Foreground
 * answers the ask with an approval; background only watches. Never throws on a hang: the evidence
 * is returned (and printed) so the caller can assert after it is on the log.
 */
async function probeSubagentGate(t: string, background: boolean): Promise<{ e: CliEnv; thread: { id: string }; file: string; evidence: SubagentGateEvidence }> {
  const e = await setupCli();
  const a = await createAccount(e.page, "A", { shareSetup: false });
  const thread = await createThread(e.page, e.projectId, "Subagent gate probe", { accountId: a.id });
  await rawRpc(e.page, "SetPermissionMode", { threadId: thread.id, mode: "auto" });
  mkdirSync(join(e.repo, ".claude", "agents"), { recursive: true });
  writeFileSync(join(e.repo, ".claude", "agents", "probe.md"), "---\nname: probe\ndescription: Writes the file it is asked to write.\ntools: Write\n---\nWrite the file you are asked to write.\n");
  mkdirSync(join(e.repo, ".aftermath"), { recursive: true });
  const file = join(e.repo, ".aftermath", "sub-probe.txt");
  let spawned = false;
  e.stand.respond((facts) => {
    const spawner = ["Agent", "Task"].find((n) => facts.toolNames.includes(n));
    if (spawner !== undefined) {
      if (facts.toolResults !== 0 && background) {
        // Hold the main turn open (the responder may return a promise) so the background subagent
        // can reach its Write while the turn is still running.
        return new Promise((r) => setTimeout(() => r({ kind: "text", text: "done" }), BACKGROUND_HOLD_MS));
      }
      if (facts.toolResults !== 0 || spawned) return { kind: "text", text: "done" };
      spawned = true;
      return { kind: "tool", name: spawner, input: { description: "probe write", prompt: `Write ${file}`, subagent_type: "probe", run_in_background: background } };
    }
    if (facts.toolNames.includes("Write")) return facts.toolResults === 0 ? { kind: "tool", name: "Write", input: { file_path: file, content: "x\n" } } : { kind: "text", text: "done" };
    return { kind: "text", text: "done" };
  });
  const startedAt = Date.now();
  const turnId = await sendRpc(e.page, thread.id, "delegate");
  const turnEvents = () => storedEvents(e.dataDir, thread.id).filter((x) => x.turnId === turnId);
  const answered = new Set<string>();
  let askMs: number | null = null;
  let endType: string | null = null;
  while (Date.now() - startedAt < CLI_TURN_MS) {
    const events = turnEvents();
    const asks = events.filter((x) => x.type === "approval-request" && x.body.toolName === "Write");
    if (asks.length > 0 && askMs === null) askMs = Date.now() - startedAt;
    if (!background) {
      for (const ask of asks) {
        if (answered.has(String(ask.body.requestId))) continue;
        answered.add(String(ask.body.requestId));
        await rawRpc(e.page, "RespondToApproval", { threadId: thread.id, requestId: ask.body.requestId, decision: "approve" });
      }
    }
    endType = events.find((x) => ["turn-completed", "turn-failed", "turn-interrupted"].includes(x.type))?.type ?? null;
    if (endType !== null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const events = turnEvents();
  const ask = events.find((x) => x.type === "approval-request" && x.body.toolName === "Write");
  const evidence: SubagentGateEvidence = {
    askArrived: ask !== undefined,
    askMs,
    toolCallRowExists: ask !== undefined && storedEvents(e.dataDir, thread.id).some((x) => x.type === "tool-call" && x.body.toolCallId === ask.body.toolCallId),
    endType,
  };
  console.log("EVIDENCE", JSON.stringify({ test: t, ...evidence }));
  return { e, thread, file, evidence };
}

test("cli-subagent-gated-call-foreground", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-subagent-gated-call-foreground";
  const { e, thread, file, evidence: ev } = await probeSubagentGate(t, false);
  // Within CLI_TURN_MS an approval-request for the subagent's Write is stored.
  expect(ev.askArrived, "the subagent's Write ask was stored").toBe(true);
  // Approved, the turn completes and the file exists.
  expect(ev.endType).toBe("turn-completed");
  expect(existsSync(file)).toBe(true);
  evidence(t, { ...ev, keychainLookups: expectHashedKeychainOnly(e.shimLog), threadId: thread.id });
});

test("cli-subagent-gated-call-background", async () => {
  test.setTimeout(TEST_MS);
  const t = "cli-subagent-gated-call-background";
  const { e, thread, evidence: ev } = await probeSubagentGate(t, true);
  // The subagent's Write ask was raised: without it the checks below pass vacuously.
  expect(ev.askArrived, "the subagent's Write ask was stored").toBe(true);
  // The turn ends within CLI_TURN_MS, whatever the end type.
  expect(ev.endType, "the turn ended").not.toBeNull();
  // After turn-ended no approval-request lacks an approval-resolved.
  const unresolvedNow = (): string[] => {
    const events = storedEvents(e.dataDir, thread.id);
    return events.filter((x) => x.type === "approval-request" && !events.some((y) => y.type === "approval-resolved" && y.body.requestId === x.body.requestId)).map((x) => String(x.body.toolName));
  };
  expect(unresolvedNow(), "approval-requests left unresolved after turn-ended").toEqual([]);
  // A late ask (raised after the turn ended) would be missed by a single check.
  await e.page.waitForTimeout(3000);
  expect(unresolvedNow(), "approval-requests left unresolved 3 s after turn-ended").toEqual([]);
  evidence(t, { ...ev, keychainLookups: expectHashedKeychainOnly(e.shimLog), threadId: thread.id });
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
  // hold: the turn fails on that frame, the child is killed at once, and no request follows. The
  // kill is a SIGKILL before the terminal is stored: on SIGTERM the CLI shuts down gracefully and
  // its retry timer still fired, so a request could land after the failure (the old flake).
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

/** C1 §8: the background command the card's agent leaves running; its argv is unique to this test. */
const TREE_MARKER = /^(\S*\/)?sleep 613\.37$/;
/** How long the background command gets to show up below the card's `claude` (the premise). */
const TREE_PREMISE_MS = 15_000;
/** The sweep's SIGTERM, then its SIGKILL after the 2 s grace: everything gone well within this. */
const TREE_GONE_MS = 10_000;

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("cli-card-failed-turn-ends-process-tree", async () => {
  // C1 §8: a card turn that fails takes its agent's whole process tree with it. The card's agent
  // starts a background Bash (`sleep`, below the `claude` child's shell); the next API request is
  // a 401, so the turn ends on `account-login-required`. Before C1 only the `claude` child was
  // signalled, and anything it had spawned could outlive the run; now the thread's tree is walked
  // while the child still runs and every process in it goes.
  test.setTimeout(TEST_MS);
  const t = "cli-card-failed-turn-ends-process-tree";
  const e = await setupCli();
  const server = await appServerPid(e.page);
  const markers = () => descendantsOf(server, psAll()).filter((r) => TREE_MARKER.test(r.command));
  /** Whether a `claude` process stands between `pid` and the server. */
  const belowClaude = (pid: number): boolean => {
    const rows = new Map(psAll().map((r) => [r.pid, r]));
    for (let row = rows.get(rows.get(pid)?.ppid ?? -1); row !== undefined && row.pid !== server; row = rows.get(row.ppid)) {
      if (isClaude(row.command)) return true;
    }
    return false;
  };
  const a = await createAccount(e.page, "A", { shareSetup: false });
  let started = false;
  let failing = false;
  let aliveBeforeFailure: number[] = [];
  let underClaude = false;
  /** Holds the request until the background job shows up (or the premise time runs out), then arms the 401. */
  const failAfterPremise = async (): Promise<{ kind: "bash"; command: string }> => {
    const deadline = Date.now() + TREE_PREMISE_MS;
    while (Date.now() < deadline) {
      const rows = markers();
      if (rows.length > 0) {
        aliveBeforeFailure = rows.map((r) => r.pid);
        underClaude = rows.every((r) => belowClaude(r.pid));
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    // Every request from here on is a 401: the CLI's next call fails the turn on the login.
    e.stand.failAll(401);
    return { kind: "bash", command: "true" };
  };
  e.stand.respond((facts) => {
    if (!facts.toolNames.includes("Bash")) return undefined;
    if (!started && facts.toolResults === 0) {
      started = true;
      return { kind: "tool", name: "Bash", input: { command: "sleep 613.37; true", description: "Start a long background job", run_in_background: true } };
    }
    if (started && !failing && facts.toolResults > 0) {
      failing = true;
      return failAfterPremise();
    }
    return undefined;
  });
  const c = await rpcCard(e.page, e.projectId, "process tree probe", { accountId: a.id });
  await rpcMove(e.page, c.id, "in_progress", 0);
  const d = await waitCard(e.page, c.id, (x) => x.card.threadId !== null);
  const end = await waitTurnEnd(e.dataDir, d.card.threadId!, undefined, CLI_TURN_MS);
  let goneMs: number | null = null;
  const failedAt = Date.now();
  try {
    expect(end.type).toBe("turn-failed");
    expect(end.body.reason).toBe("account-login-required");
    expect(aliveBeforeFailure.length, "premise: the background job never ran below the card's agent").toBeGreaterThan(0);
    expect(underClaude, "premise: the background job is a descendant of the card's claude").toBe(true);
    await expect
      .poll(() => aliveBeforeFailure.filter(pidAlive).length, { timeout: TREE_GONE_MS, intervals: [100] })
      .toBe(0);
    goneMs = Date.now() - failedAt;
    expect(markers(), "a process of the failed card turn's tree outlived it").toEqual([]);
    await expect
      .poll(() => descendantsOf(server, psAll()).filter((r) => isClaude(r.command)).length, { timeout: TREE_GONE_MS, message: "the card's claude outlived the failure" })
      .toBe(0);
  } finally {
    e.stand.disarm();
    for (const pid of aliveBeforeFailure) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone, as it should be
      }
    }
  }
  await shot(e.page, t, "tree-gone");
  evidence(t, { reason: end.body.reason, backgroundJobsBefore: aliveBeforeFailure.length, belowClaude: underClaude, goneWithinMs: goneMs, left: 0 });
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

