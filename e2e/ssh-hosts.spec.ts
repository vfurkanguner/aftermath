import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, cpSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { type CaptureBrowser, captureBrowser } from "./helpers/auth-browser";
import { type Blackhole, type FakeAnthropic, startBlackhole, startFakeAnthropic } from "./helpers/fake-anthropic";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { launchApp, type Launched } from "./helpers/launch";
import { FIXTURES_DIR } from "./helpers/project";
import { disposeInstances, type Instance, launchInstance } from "./helpers/phase14";
import { accountEnv, openRemoteWindow, proxySession, signInAccount } from "./helpers/phase14-pairing";
import { panelOf } from "./helpers/dock";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { closeSettings, rpcValue } from "./helpers/phase9";
import { createWorktreeChatRpc } from "./helpers/worktree-chat";
import { openSettings } from "./helpers/phase9";
import { repoRoot } from "./helpers/target";

/*
 * AFT-525: SSH hosts under Settings › Machines. Never a real host: `ssh` is the fake shim in
 * `fixtures/fake-ssh/ssh.mjs` (its "remote" is a scratch HOME on this machine; aliases named
 * `changed-*` and `denied-*` fail as OpenSSH does). The sample config has an `Include`, a ProxyJump
 * and a wildcard block; known_hosts has a plain name and a hashed line.
 *
 * - the hosts appear as "SSH · alias (user@host)", the jump host is said, wildcards are not hosts,
 *   a known_hosts name without a config entry is offered as recently used, hashed lines are counted;
 * - a changed host key and a refused key fail with their own words, never auto-accepted;
 * - connecting to a good host probes it, uploads and installs the pinned server under
 *   ~/.aftermath, starts it bound to loopback and forwards it through the tunnel (`-L`); every ssh
 *   call carries BatchMode, StrictHostKeyChecking=yes and ForwardAgent=no. This app is not signed
 *   in, so admission stops there with the sign-in message (the server is bound to an account).
 * - signed in (the fake auth Worker), Connect ends with the host as a connected own server in the
 *   Machines list; its window opens online through the tunnel, and a chat runs there (the remote's
 *   own agent with the remote user's own Claude Code config, in a project on the remote).
 * - after each run: closing the app ends every tunnel (each `ssh -N -L` the shim logged: its pid gone,
 *   its local port closed); then, the app closed so its reconnect cannot start it again, the remote
 *   server is stopped and nothing of it is left: its pid is gone and neither of its loopback ports
 *   answers (the `serve` process and the headless server it runs). The spec runs repeated, each run
 *   on its own scratch tree and ports.
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const INSTALL_MS = 120_000;
const SHIM = join(repoRoot, "e2e/fixtures/fake-ssh/ssh.mjs");
const SERVER = join(repoRoot, "packages/server");
const SHOTS = join(import.meta.dirname, "artifacts", "ssh-hosts");

let app: Launched | null = null;
let inst: Instance | undefined;
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
let api: FakeAnthropic | undefined;
let hole: Blackhole | undefined;
let root = "";
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
  await disposeInstances([inst]);
  inst = undefined;
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  await api?.close().catch(() => undefined);
  await hole?.close().catch(() => undefined);
  api = undefined;
  hole = undefined;
  // A test that failed early still leaves no tunnel and no remote server behind.
  if (root !== "") {
    for (const t of tunnels()) if (alive(t.pid)) process.kill(t.pid, "SIGKILL");
    await stopRemoteServer("box").catch(() => undefined);
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
  root = "";
});

const readFileSafe = (p: string): string => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const answers = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const c = connect({ host: "127.0.0.1", port });
    c.once("connect", () => (c.destroy(), resolve(true)));
    c.once("error", () => resolve(false));
  });

/** The remote server's pid and loopback ports, as its start step wrote them under ~/.aftermath/run. */
const remoteRun = (alias: string) => {
  const run = join(root, "remote", alias, ".aftermath", "run");
  const num = (f: string) => Number(readFileSafe(join(run, f)));
  return { pid: num("pid"), ports: [num("http-port"), num("direct-port")].filter((p) => Number.isInteger(p) && p > 0) };
};

/**
 * Stops the remote server the shim started (SIGTERM, then SIGKILL after 10 s) and waits until
 * nothing of it is left: its pid gone and none of its ports answering. Resolves what it saw.
 */
const stopRemoteServer = async (alias: string): Promise<{ pid: number; pidGone: boolean; openPorts: number[] }> => {
  const { pid, ports } = remoteRun(alias);
  if (Number.isInteger(pid) && pid > 0 && alive(pid)) {
    process.kill(pid, "SIGTERM");
    const until = Date.now() + 10_000;
    while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
    if (alive(pid)) process.kill(pid, "SIGKILL");
  }
  let openPorts: number[] = ports;
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    openPorts = [];
    for (const p of ports) if (await answers(p)) openPorts.push(p);
    if (openPorts.length === 0) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  return { pid, pidGone: !(pid > 0 && alive(pid)), openPorts };
};

/** In the test itself: the remote server ran, and once the app is closed and it is stopped, nothing of it is left. */
const expectNoRemoteServerLeft = async (alias: string): Promise<void> => {
  const before = remoteRun(alias);
  expect(before.pid, "the remote server's pid file").toBeGreaterThan(0);
  expect(before.ports, "the remote server's loopback ports").toHaveLength(2);
  const after = await stopRemoteServer(alias);
  expect(after.pidGone, `remote server pid ${after.pid} still running`).toBe(true);
  expect(after.openPorts, "remote server ports still answering").toEqual([]);
};

/** Every tunnel the shim opened (`ssh -N -L 127.0.0.1:<local>:127.0.0.1:<remote>`): its pid and local port. */
const tunnels = (): { pid: number; localPort: number }[] =>
  readFileSafe(join(root, "ssh.log"))
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { pid?: number; forward: string | null })
    .filter((c) => c.forward !== null && typeof c.pid === "number")
    .map((c) => ({ pid: c.pid!, localPort: Number(c.forward!.split(":")[1]) }));

/** After the app closed: every tunnel it opened has ended (pid gone) and none of their local ports answers. */
const expectNoTunnelLeft = async (): Promise<void> => {
  const all = tunnels();
  expect(all.length, "the app opened at least one tunnel").toBeGreaterThan(0);
  const left = async () => {
    const out: string[] = [];
    for (const t of all) {
      if (alive(t.pid)) out.push(`pid ${t.pid}`);
      if (await answers(t.localPort)) out.push(`port ${t.localPort}`);
    }
    return out;
  };
  await expect.poll(left, { timeout: 15_000, message: "tunnels still running after the app closed" }).toEqual([]);
};

/** The scratch tree: a sample SSH config, known_hosts, the server tarball; the env that points the app at them. */
const sshRig = (): Record<string, string> => {
  mkdirSync(SHOTS, { recursive: true });
  root = mkdtempSync(join(tmpdir(), "aftermath-ssh-e2e-"));
  const sshDir = join(root, "ssh");
  mkdirSync(join(sshDir, "conf.d"), { recursive: true });
  writeFileSync(
    join(sshDir, "config"),
    [
      `Include ${join(sshDir, "conf.d")}/*.conf`,
      "Host box",
      "  HostName box.example",
      "  User dev",
      "  IdentityFile ~/.ssh/id_box",
      "Host changed-host denied-host",
      "  HostName 192.0.2.10",
      "Host *.wild *",
      "  ServerAliveInterval 5",
      "",
    ].join("\n"),
  );
  writeFileSync(join(sshDir, "conf.d", "inner.conf"), "Host inner\n  HostName inner.internal\n  User ops\n  ProxyJump box\n");
  writeFileSync(join(sshDir, "known_hosts"), "recent.example ssh-ed25519 AAAA\nbox.example ssh-ed25519 AAAA\n|1|aGFzaA==|aGFzaA== ssh-ed25519 AAAA\n");

  // The pinned server as a tarball of the built server (its node_modules linked: this "remote" is local).
  const stage = join(root, "stage");
  mkdirSync(stage, { recursive: true });
  cpSync(join(SERVER, "dist"), join(stage, "dist"), { recursive: true });
  symlinkSync(join(SERVER, "node_modules"), join(stage, "node_modules"));
  const platform = `${process.platform === "darwin" ? "darwin" : "linux"}-${process.arch === "arm64" ? "arm64" : "x64"}`;
  expect(spawnSync("tar", ["-czf", join(root, `server-${platform}.tar.gz`), "-C", stage, "."]).status).toBe(0);

  return {
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
    AFTERMATH_SSH_BIN: SHIM,
    AFTERMATH_SSH_CONFIG: join(sshDir, "config"),
    AFTERMATH_SSH_KNOWN_HOSTS: join(sshDir, "known_hosts"),
    AFTERMATH_SSH_SERVER_TARBALL: join(root, "server-{platform}.tar.gz"),
    FAKE_SSH_REMOTE_ROOT: join(root, "remote"),
    FAKE_SSH_LOG: join(root, "ssh.log"),
  };
};

test("ssh-hosts-list-failures-and-connect", async () => {
  test.setTimeout(240_000);
  const env = sshRig();
  const log = env.FAKE_SSH_LOG!;
  app = await launchApp(env);
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  await page.getByTestId("sidebar-footer").getByTestId("open-machines").click();
  const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  const ssh = panel.getByTestId("ssh-hosts");
  await expect(ssh).toBeVisible({ timeout: UI_MS });

  // The list: config hosts (Include read in place), the jump host said, no wildcard rows.
  const row = (alias: string) => ssh.locator(`[data-testid="ssh-host-row"][data-alias="${alias}"]`);
  await expect(row("box").getByTestId("ssh-host-label")).toHaveText("SSH · box (dev@box.example)");
  await expect(row("inner").getByTestId("ssh-host-label")).toHaveText("SSH · inner (ops@inner.internal)");
  await expect(row("inner").getByTestId("ssh-host-jump")).toHaveText("via box");
  await expect(row("box")).toHaveAttribute("data-state", "not-connected");
  await expect(row("box").getByTestId("ssh-host-state")).toHaveText("Not connected");
  await expect(ssh.locator('[data-testid="ssh-host-row"][data-alias*="*"]')).toHaveCount(0);
  // known_hosts: a name without a config entry is offered; box.example (box's HostName) is not doubled; hashed counted.
  await expect(row("recent.example")).toHaveCount(1);
  await expect(row("box.example")).toHaveCount(0);
  await expect(ssh.getByTestId("ssh-hosts-hashed")).toContainText("1 hosts");
  await page.screenshot({ path: join(SHOTS, "list.png") });

  // A changed host key: refused with its own warning, never accepted.
  await row("changed-host").getByTestId("ssh-host-connect").click();
  await expect(row("changed-host")).toHaveAttribute("data-failure", "host-key-changed", { timeout: UI_MS });
  await expect(row("changed-host").getByTestId("ssh-host-error")).toContainText("CHANGED");
  await expect(row("changed-host").getByTestId("ssh-host-connect")).toHaveText("Try again");
  // An authentication failure.
  await row("denied-host").getByTestId("ssh-host-connect").click();
  await expect(row("denied-host")).toHaveAttribute("data-failure", "auth-failed", { timeout: UI_MS });
  await expect(row("denied-host").getByTestId("ssh-host-error")).toContainText("refused every key");
  await page.screenshot({ path: join(SHOTS, "failures.png") });

  // Connect: probe, upload, install, start on loopback, tunnel; admission needs a signed-in Mac.
  await row("box").getByTestId("ssh-host-connect").click();
  await expect(row("box")).toHaveAttribute("data-failure", "not-signed-in", { timeout: INSTALL_MS });
  await expect(row("box").getByTestId("ssh-host-error")).toContainText("Sign in on this Mac first");
  const remote = join(root, "remote", "box", ".aftermath");
  const version = readFileSafe(join(remote, "run", "version"));
  expect(version).not.toBe("");
  expect(existsSync(join(remote, "server", version, "dist", "cli.js"))).toBe(true);
  expect(readFileSafe(join(remote, "run", "server.log"))).toContain("claim code");
  await page.screenshot({ path: join(SHOTS, "connect-needs-sign-in.png") });

  // Every ssh call was non-interactive, strict about host keys and never forwarded the agent; one forwarded the server.
  const calls = readFileSafe(log)
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as { alias: string; options: string[]; forward: string | null });
  expect(calls.length).toBeGreaterThan(3);
  for (const c of calls) expect(c.options).toEqual(expect.arrayContaining(["-o BatchMode=yes", "-o StrictHostKeyChecking=yes", "-o ForwardAgent=no"]));
  const forwards = calls.filter((c) => c.alias === "box" && c.forward !== null);
  expect(forwards.length).toBeGreaterThan(0);
  expect(forwards[0]!.forward).toMatch(/^127\.0\.0\.1:\d+:127\.0\.0\.1:\d+$/);
  // The server ran there, bound to loopback only (its ports answer here because this "remote" is local).
  const { ports } = remoteRun("box");
  for (const p of ports) expect(await answers(p)).toBe(true);

  // No tunnel and no remote server is left after the run.
  await app.cleanup();
  app = null;
  await expectNoTunnelLeft();
  await expectNoRemoteServerLeft("box");
});

/** The fake remote user's dummy key for the fake Messages API (never a real credential). */
const REMOTE_API_KEY = "sk-ant-e2e-remote-dummy";

test("ssh-hosts-connect-signed-in-and-run-a-chat", async () => {
  test.setTimeout(300_000);
  const env = sshRig();
  // The remote user's OWN Claude Code login, as they would set it up there: a dummy apiKeyHelper and
  // the fake Messages API in ~/.claude/settings.json under the remote's HOME. Aftermath copies no
  // credentials: the headless server there runs the real agent with whatever the remote user has
  // (its packaged profile ignores every test switch). Any other egress goes to a blackhole.
  api = await startFakeAnthropic(REMOTE_API_KEY);
  hole = await startBlackhole();
  const remoteClaude = join(root, "remote", "box", ".claude");
  mkdirSync(remoteClaude, { recursive: true });
  writeFileSync(
    join(remoteClaude, "settings.json"),
    JSON.stringify({
      apiKeyHelper: `printf ${REMOTE_API_KEY}`,
      env: {
        ANTHROPIC_BASE_URL: api.url,
        HTTPS_PROXY: hole.url,
        HTTP_PROXY: hole.url,
        NO_PROXY: "127.0.0.1,localhost",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_TELEMETRY: "1",
        DISABLE_ERROR_REPORTING: "1",
        DISABLE_AUTOUPDATER: "1",
      },
    }),
  );
  env.FAKE_SSH_REMOTE_ENV = JSON.stringify({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_AUTOUPDATER: "1" });
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  inst = await launchInstance("A", { env: { ...env, ...accountEnv(issuer) } });
  await signInAccount({ issuer, browser }, inst, "owner");

  // Connect: installed, started, tunnelled and admitted with the server's own claim code.
  const panel = await openSettings(inst.page, "machines");
  const row = panel.locator('[data-testid="ssh-host-row"][data-alias="box"]');
  await row.getByTestId("ssh-host-connect").click();
  await expect(row).toHaveAttribute("data-state", "connected", { timeout: INSTALL_MS });
  await expect(row.getByTestId("ssh-host-state")).toHaveText("Connected");
  // The host is now an ordinary machine: an own server, reached over its direct route (the tunnel).
  const machine = panel.locator('[data-testid="machine-row"][data-kind="server"]');
  await expect(machine).toHaveCount(1, { timeout: CONNECT_MS });
  await expect(machine).toHaveAttribute("data-route", "direct", { timeout: CONNECT_MS });
  const hostId = (await machine.getAttribute("data-machine-id"))!;
  await inst.page.screenshot({ path: join(SHOTS, "connected.png") });

  // Its window opens online, through the SSH tunnel.
  const opened = inst.app.waitForEvent("window", { timeout: CONNECT_MS });
  await machine.getByTestId("machine-open").click();
  const remote = await opened;
  await remote.waitForLoadState("domcontentloaded");
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: CONNECT_MS });

  // A chat runs there: a project on the remote, a thread, one turn of the remote's own agent to its end.
  const repo = join(root, "remote", "box", "repo");
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => expect(spawnSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...a], { cwd: repo }).status).toBe(0);
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "remote\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const s = await proxySession(remote, hostId);
  try {
    const project = await s.call("AddProject", { path: repo });
    expect(project.ok, JSON.stringify(project)).toBe(true);
    const projectId = (project as { value: { id: string } }).value.id;
    const thread = await s.call("CreateThread", { projectId, agent: "claude", model: "haiku", permissionMode: "auto", title: "over ssh" });
    expect(thread.ok, JSON.stringify(thread)).toBe(true);
    const threadId = (thread as { value: { id: string } }).value.id;
    const sent = await s.call("SendMessage", { threadId, text: "echo hello from the ssh host" });
    expect(sent.ok, JSON.stringify(sent)).toBe(true);
    const remoteDb = join(root, "remote", "box", ".aftermath", "data", "aftermath.db");
    const completed = (): number => {
      const db = new DatabaseSync(remoteDb, { readOnly: true });
      try {
        return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'").get(threadId) as { n: number }).n;
      } finally {
        db.close();
      }
    };
    const seen = (): string => {
      const db = new DatabaseSync(remoteDb, { readOnly: true });
      try {
        const rows = db.prepare("SELECT type, substr(body, 1, 300) AS p FROM messages WHERE thread_id = ? ORDER BY seq").all(threadId) as { type: string; p: string }[];
        return rows.map((r) => `${r.type}: ${r.p}`).join("\n");
      } catch (e) {
        return String(e);
      } finally {
        db.close();
      }
    };
    await expect
      .poll(completed, { timeout: INSTALL_MS })
      .toBe(1)
      .catch((e: unknown) => {
        throw new Error(`${String(e)}\nremote thread messages:\n${seen()}\nremote server log:\n${readFileSafe(join(root, "remote", "box", ".aftermath", "run", "server.log")).slice(-3000)}`);
      });
    // The agent that answered is the remote's, with the remote user's own (dummy) key.
    expect(api!.requests()).toBeGreaterThan(0);
    expect(api!.facts.every((f) => f.expectedKey)).toBe(true);
  } finally {
    s.close();
  }
  await remote.screenshot({ path: join(SHOTS, "remote-window.png") });

  // No remote server is left after the run (the app closed first: its reconnect would start it again).
  await disposeInstances([inst]);
  inst = undefined;
  await expectNoTunnelLeft();
  await expectNoRemoteServerLeft("box");
});

// ---------------------------------------------------------------- AFT-644: the chat's machine picker

const MOVE_MS = 120_000;

/** One value from this instance's own DB (read-only). */
const localRow = <T>(dataDir: string, query: string, ...args: string[]): T | undefined => {
  const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
  try {
    return db.prepare(query).get(...args) as T | undefined;
  } finally {
    db.close();
  }
};

/** The instance's fixture repo (its stored path may be the resolved one: matched by its folder name). */
const projectIdOf = (i: Instance): string =>
  localRow<{ id: string }>(i.dataDir, "SELECT id FROM projects WHERE path LIKE ? ORDER BY created_at LIMIT 1", `%/${basename(i.repo)}`)!.id;

/** A root chat in the instance's fixture project, its panel open. */
const chatIn = async (i: Instance, title: string) => {
  const thread = await threadOf(i.page, projectIdOf(i), title);
  return { thread, panel: await openThreadPanel(i.page, thread) };
};

test("machine-picker-lists-a-never-connected-ssh-host", async () => {
  test.setTimeout(120_000);
  inst = await launchInstance("A", { env: sshRig() });
  const { panel } = await chatIn(inst, "Picker lists ssh");
  await panel.getByTestId("machine-picker").click();
  const menu = inst.page.getByTestId("machine-picker-menu");
  const box = menu.locator('[data-testid="machine-picker-ssh"][data-alias="box"]');
  await expect(box).toContainText("box", { timeout: UI_MS });
  await expect(box).toContainText("Not connected");
  await inst.page.screenshot({ path: join(SHOTS, "picker-lists-ssh.png") });
});

test("machine-picker-add-ssh-host-opens-settings", async () => {
  test.setTimeout(120_000);
  inst = await launchInstance("A", { env: sshRig() });
  const { panel } = await chatIn(inst, "Add ssh host");
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").getByTestId("machine-picker-add-ssh").click();
  await expect(inst.page.locator('[data-testid="settings-panel"][data-state="ready"]').getByTestId("ssh-hosts")).toBeVisible({ timeout: UI_MS });
});

test("machine-picker-ssh-pick-that-fails-keeps-the-chat-and-says-why", async () => {
  test.setTimeout(240_000);
  // Not signed in: the server installs and starts there, then admission stops with the sign-in reason.
  inst = await launchInstance("A", { env: sshRig() });
  const { thread, panel } = await chatIn(inst, "Stays here");
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").locator('[data-testid="machine-picker-ssh"][data-alias="box"]').click();
  const move = inst.page.getByTestId("thread-move-dialog");
  await move.getByTestId("thread-move-confirm").click();
  const note = move.getByTestId("thread-move-note");
  await expect(note).toHaveAttribute("data-tone", "error", { timeout: INSTALL_MS });
  await expect(note).toContainText("Sign in on this Mac first");
  await expect(panel.getByTestId("machine-picker")).toContainText("This Mac");
  expect(localRow<{ s: string | null }>(inst.dataDir, "SELECT move_state AS s FROM threads WHERE id = ?", thread.id)?.s ?? null).toBeNull();
  await inst.page.screenshot({ path: join(SHOTS, "picker-ssh-failed.png") });
  // Its way out: Settings › Machines.
  await move.getByTestId("thread-move-note-action").click();
  await expect(inst.page.locator('[data-testid="settings-panel"][data-state="ready"]').getByTestId("ssh-hosts")).toBeVisible({ timeout: UI_MS });
});

test("machine-picker-ssh-pick-connects-then-moves-the-chat-and-lists-the-host-once", async () => {
  test.setTimeout(420_000);
  const env = sshRig();
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  inst = await launchInstance("A", { env: { ...env, ...accountEnv(issuer) } });
  await signInAccount({ issuer, browser }, inst, "owner");
  // A worktree chat with one turn behind it (as the thread-move-push spec moves).
  const made = await createWorktreeChatRpc(inst.page, projectIdOf(inst), "Move me over ssh");
  if (!made.ok) throw new Error(`CreateThread: ${made.tag}`);
  const thread = { id: made.id };
  await rpcValue(inst.page, "SendMessage", { threadId: thread.id, text: "echo before the move" });
  await expect
    .poll(() => localRow<{ n: number }>(inst!.dataDir, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'", thread.id)?.n, { timeout: UI_MS * 2 })
    .toBe(1);
  await inst.page.locator(`[data-testid="thread-row"][data-thread-id="${thread.id}"]`).click();
  const panel = panelOf(inst.page, thread.id);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });

  // The remote user has no Claude Code login yet: one pick installs and connects, then the move is
  // refused before anything moves, with the sign-in there as its way out.
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").locator('[data-testid="machine-picker-ssh"][data-alias="box"]').click();
  const move = inst.page.getByTestId("thread-move-dialog");
  await move.getByTestId("thread-move-confirm").click();
  const note = move.getByTestId("thread-move-note");
  await expect(note).toHaveAttribute("data-tone", "error", { timeout: INSTALL_MS });
  // AFT-645: the note names the sign-in there; its action opens the link sign-in.
  await expect(note).toHaveText("Sign in to Claude Code on box");
  await expect(move.getByTestId("thread-move-note-action")).toBeVisible();
  expect(localRow<{ n: number }>(inst.dataDir, "SELECT COUNT(*) AS n FROM thread_moves")?.n).toBe(0);
  await inst.page.screenshot({ path: join(SHOTS, "picker-ssh-agent-signed-out.png") });

  await move.getByTestId("thread-move-dialog-cancel").click();
  // Connected now: the host is listed once, as a machine, never again as an SSH host to connect.
  await panel.getByTestId("machine-picker").click();
  const menu = inst.page.getByTestId("machine-picker-menu");
  // (the only other machine of this fresh instance: the server it became, named by the remote)
  await expect(menu.getByTestId("thread-move-to")).toHaveCount(1, { timeout: CONNECT_MS });
  await expect(menu.locator('[data-testid="machine-picker-ssh"][data-alias="box"]')).toHaveCount(0);
  const hostId = (await menu.getByTestId("thread-move-to").getAttribute("data-host-id"))!;
  await inst.page.keyboard.press("Escape");

  // The remote user signs in there (their own dummy key) and has the project: the pick moves the chat.
  api = await startFakeAnthropic(REMOTE_API_KEY);
  mkdirSync(join(root, "remote", "box", ".claude"), { recursive: true });
  writeFileSync(join(root, "remote", "box", ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: `printf ${REMOTE_API_KEY}`, env: { ANTHROPIC_BASE_URL: api.url } }));
  const remoteRepo = join(root, "remote", "box", "repo");
  expect(spawnSync("git", ["clone", "-q", inst.repo, remoteRepo]).status).toBe(0);
  const remoteWindow = await openRemoteWindow(inst, hostId);
  const s = await proxySession(remoteWindow, hostId);
  try {
    expect((await s.call("AddProject", { path: remoteRepo })).ok).toBe(true);
  } finally {
    s.close();
  }
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").locator(`[data-testid="thread-move-to"][data-host-id="${hostId}"]`).click();
  await move.getByTestId("thread-move-confirm").click();
  await expect
    .poll(() => localRow<{ s: string }>(inst!.dataDir, "SELECT state AS s FROM thread_moves WHERE thread_id = ? AND direction = 'out'", thread.id)?.s, { timeout: MOVE_MS })
    .toMatch(/^(committed|done)$/)
    .catch((e: unknown) => {
      const rows = (dataDir: string) => {
        try {
          const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
          try {
            return JSON.stringify(db.prepare("SELECT direction, state, error, bytes_done, bytes_total FROM thread_moves").all());
          } finally {
            db.close();
          }
        } catch (err) {
          return String(err);
        }
      };
      const remoteData = join(root, "remote", "box", ".aftermath", "data");
      throw new Error(
        `${String(e)}\nlocal moves: ${rows(inst!.dataDir)}\nremote moves: ${rows(remoteData)}\nremote server log:\n${readFileSafe(join(root, "remote", "box", ".aftermath", "run", "server.log")).slice(-4000)}`,
      );
    });
  await inst.page.screenshot({ path: join(SHOTS, "picker-ssh-moved.png") });

  await disposeInstances([inst]);
  inst = undefined;
  await expectNoTunnelLeft();
  await expectNoRemoteServerLeft("box");
});

// AFT-661: the whole way in one confirm: connect, then the move to the machine the host became.
test("machine-picker-ssh-pick-connects-and-moves-in-one-step", async () => {
  test.setTimeout(420_000);
  const env = sshRig();
  api = await startFakeAnthropic(REMOTE_API_KEY);
  mkdirSync(join(root, "remote", "box", ".claude"), { recursive: true });
  writeFileSync(join(root, "remote", "box", ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: `printf ${REMOTE_API_KEY}`, env: { ANTHROPIC_BASE_URL: api.url } }));
  // The remote is ready before the pick: a connect while signed out here leaves the server running
  // there, unpaired; it gets the project (its row: nothing here can open that server yet).
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  inst = await launchInstance("A", { env: { ...env, ...accountEnv(issuer) } });
  const i = inst;
  const panel = await openSettings(i.page, "machines");
  const row = panel.locator('[data-testid="ssh-host-row"][data-alias="box"]');
  await row.getByTestId("ssh-host-connect").click();
  await expect(row).toHaveAttribute("data-failure", "not-signed-in", { timeout: INSTALL_MS });
  const remoteRepo = join(root, "remote", "box", "repo");
  expect(spawnSync("git", ["clone", "-q", i.repo, remoteRepo]).status).toBe(0);
  const remoteDb = new DatabaseSync(join(root, "remote", "box", ".aftermath", "data", "aftermath.db"));
  try {
    remoteDb.exec("PRAGMA busy_timeout = 5000");
    remoteDb.prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, 'repo', ?, ?)").run(randomUUID(), realpathSync(remoteRepo), new Date().toISOString());
  } finally {
    remoteDb.close();
  }
  await closeSettings(i.page);
  await signInAccount({ issuer, browser }, i, "owner");

  const made = await createWorktreeChatRpc(i.page, projectIdOf(i), "Straight over ssh");
  if (!made.ok) throw new Error(`CreateThread: ${made.tag}`);
  await rpcValue(i.page, "SendMessage", { threadId: made.id, text: "echo before the move" });
  await expect
    .poll(() => localRow<{ n: number }>(i.dataDir, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'", made.id)?.n, { timeout: UI_MS * 2 })
    .toBe(1);
  await i.page.locator(`[data-testid="thread-row"][data-thread-id="${made.id}"]`).click();
  await panelOf(i.page, made.id).getByTestId("machine-picker").click();
  await i.page.getByTestId("machine-picker-menu").locator('[data-testid="machine-picker-ssh"][data-alias="box"]').click();
  const move = i.page.getByTestId("thread-move-dialog");
  await move.getByTestId("thread-move-confirm").click();
  // No second pick: the dialog closes by itself once the move has begun, and the chat arrives there.
  const outcome = async () => {
    if ((await move.count()) === 0) return "closed";
    const refusal = move.locator('[data-testid="thread-move-note"][data-tone="error"]');
    return (await refusal.count()) === 0 ? "moving" : await refusal.textContent();
  };
  await expect.poll(outcome, { timeout: INSTALL_MS }).not.toBe("moving");
  expect(await outcome()).toBe("closed");
  await expect
    .poll(() => localRow<{ s: string }>(i.dataDir, "SELECT state AS s FROM thread_moves WHERE thread_id = ? AND direction = 'out'", made.id)?.s, { timeout: MOVE_MS })
    .toMatch(/^(committed|done)$/);
  expect(localRow<{ n: number }>(i.dataDir, "SELECT COUNT(*) AS n FROM thread_moves")?.n).toBe(1);
});

// ---------------------------------------------------------------- AFT-645: sign the agent in there with a link

const FAKE_CODEX_DIR = join(repoRoot, "e2e/fixtures/fake-codex-login");

test("machine-picker-ssh-signed-out-agent-signs-in-with-a-link-then-the-chat-moves", async () => {
  test.setTimeout(420_000);
  const env = sshRig();
  // The remote user's Codex is the stand-in: signed out until its device-code login is approved.
  env.FAKE_SSH_REMOTE_ENV = JSON.stringify({ PATH: `${FAKE_CODEX_DIR}:${process.env.PATH ?? ""}` });
  const remoteCodex = join(root, "remote", "box", ".codex");
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  inst = await launchInstance("A", { env: { ...env, ...accountEnv(issuer) } });
  await signInAccount({ issuer, browser }, inst, "owner");
  const thread = await rpcValue<{ id: string }>(inst.page, "CreateThread", {
    projectId: projectIdOf(inst),
    agent: "codex",
    model: "default",
    permissionMode: "auto",
    title: "Codex over ssh",
    worktree: true,
  });
  // One turn behind it (the scripted agent under Codex's name), as the AFT-644 move does.
  await rpcValue(inst.page, "SendMessage", { threadId: thread.id, text: "echo before the move" });
  await expect
    .poll(() => localRow<{ n: number }>(inst!.dataDir, "SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'", thread.id)?.n, { timeout: UI_MS * 2 })
    .toBe(1);
  await inst.page.locator(`[data-testid="thread-row"][data-thread-id="${thread.id}"]`).click();
  const panel = panelOf(inst.page, thread.id);
  await expect(panel.getByTestId("composer-input")).toBeVisible({ timeout: UI_MS });

  // One pick installs and connects; the move is refused (Codex signed out there) with the sign-in as its way.
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").locator('[data-testid="machine-picker-ssh"][data-alias="box"]').click();
  const move = inst.page.getByTestId("thread-move-dialog");
  await move.getByTestId("thread-move-confirm").click();
  const note = move.getByTestId("thread-move-note");
  await expect(note).toHaveText("Sign in to Codex on box", { timeout: INSTALL_MS });
  expect(localRow<{ n: number }>(inst.dataDir, "SELECT COUNT(*) AS n FROM thread_moves")?.n).toBe(0);

  await move.getByTestId("thread-move-dialog-cancel").click();

  // The remote has the project (the move lands in it).
  await panel.getByTestId("machine-picker").click();
  const menu = inst.page.getByTestId("machine-picker-menu");
  await expect(menu.getByTestId("thread-move-to")).toHaveCount(1, { timeout: CONNECT_MS });
  const hostId = (await menu.getByTestId("thread-move-to").getAttribute("data-host-id"))!;
  await inst.page.keyboard.press("Escape");
  const remoteRepo = join(root, "remote", "box", "repo");
  expect(spawnSync("git", ["clone", "-q", inst.repo, remoteRepo]).status).toBe(0);
  const remoteWindow = await openRemoteWindow(inst, hostId);
  const s = await proxySession(remoteWindow, hostId);
  try {
    expect((await s.call("AddProject", { path: remoteRepo })).ok).toBe(true);
  } finally {
    s.close();
  }

  // Picked again: refused again, and this time the note's action opens the link sign-in.
  await panel.getByTestId("machine-picker").click();
  await inst.page.getByTestId("machine-picker-menu").locator(`[data-testid="thread-move-to"][data-host-id="${hostId}"]`).click();
  await move.getByTestId("thread-move-confirm").click();
  await expect(note).toHaveText(/^Sign in to Codex on /, { timeout: CONNECT_MS });
  await move.getByTestId("thread-move-note-action").click();
  const dialog = inst.page.getByTestId("agent-sign-in");
  await expect(dialog).toHaveAttribute("data-state", "started", { timeout: CONNECT_MS });
  await expect(dialog.getByTestId("agent-sign-in-link")).toHaveAttribute("href", "https://auth.fake.example/codex/device");
  await expect(dialog.getByTestId("agent-sign-in-code")).toHaveText("FAKE-12345");
  await inst.page.screenshot({ path: join(SHOTS, "sign-in-dialog.png") });

  // The owner finishes on the page: the login ends there, and the chat moves by itself.
  writeFileSync(join(remoteCodex, "approved"), "yes\n");
  await expect
    .poll(() => localRow<{ s: string }>(inst!.dataDir, "SELECT state AS s FROM thread_moves WHERE thread_id = ? AND direction = 'out'", thread.id)?.s, { timeout: MOVE_MS })
    .toMatch(/^(committed|done)$/)
    .catch((e: unknown) => {
      const rows = (dataDir: string) => {
        try {
          const db = new DatabaseSync(join(dataDir, "aftermath.db"), { readOnly: true });
          try {
            return JSON.stringify(db.prepare("SELECT direction, state, error, bytes_done, bytes_total FROM thread_moves").all());
          } finally {
            db.close();
          }
        } catch (err) {
          return String(err);
        }
      };
      const remoteData = join(root, "remote", "box", ".aftermath", "data");
      throw new Error(
        `${String(e)}\nlocal moves: ${rows(inst!.dataDir)}\nremote moves: ${rows(remoteData)}\nremote server log:\n${readFileSafe(join(root, "remote", "box", ".aftermath", "run", "server.log")).slice(-4000)}`,
      );
    });
  await expect(dialog).toBeHidden();
  // Signed in there by its own login (credentials there, none copied), never through a terminal.
  expect(existsSync(join(remoteCodex, "signed-in"))).toBe(true);
  const sshCommands = readFileSafe(env.FAKE_SSH_LOG!);
  expect(sshCommands).not.toContain("codex login");
  await inst.page.screenshot({ path: join(SHOTS, "sign-in-moved.png") });

  await disposeInstances([inst]);
  inst = undefined;
  await expectNoTunnelLeft();
  await expectNoRemoteServerLeft("box");
});

// ---------------------------------------------------------------- AFT-647: the remote server as a service

/*
 * The fake remote's `systemctl --user`, `loginctl` and `launchctl` are the shim's own stand-ins
 * (`fixtures/fake-ssh/bin`): a user bus only with `FAKE_SSH_SYSTEMD=1`, linger refused with
 * `FAKE_SSH_LINGER=refuse`, launchd never (so no test touches this Mac's real launchd). A "reboot" of
 * the remote is its server killed, then the unit started as systemd would at boot: no app involved.
 */

const REMOTE_UNIT = "aftermath-ssh";

/** Runs the fake remote's `systemctl --user …` as the remote user (its HOME), as systemd would at boot. */
const remoteSystemctl = (alias: string, ...args: string[]) =>
  spawnSync(join(repoRoot, "e2e/fixtures/fake-ssh/bin/systemctl"), ["--user", ...args], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "XDG_CONFIG_HOME")), HOME: join(root, "remote", alias), FAKE_SSH_SYSTEMD: "1" },
    encoding: "utf8",
  });

/** Signs in, connects `box` from Settings › Machines and answers its row and machine id. */
const connectSignedIn = async (env: Record<string, string>) => {
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  inst = await launchInstance("A", { env: { ...env, ...accountEnv(issuer) } });
  await signInAccount({ issuer, browser }, inst, "owner");
  const panel = await openSettings(inst.page, "machines");
  const row = panel.locator('[data-testid="ssh-host-row"][data-alias="box"]');
  await row.getByTestId("ssh-host-connect").click();
  await expect(row).toHaveAttribute("data-state", "connected", { timeout: INSTALL_MS });
  const machine = panel.locator('[data-testid="machine-row"][data-kind="server"]');
  await expect(machine).toHaveCount(1, { timeout: CONNECT_MS });
  return { panel, row, machine, hostId: (await machine.getAttribute("data-machine-id"))! };
};

test("ssh-host-runs-as-a-service-and-comes-back-after-a-remote-reboot", async () => {
  test.setTimeout(300_000);
  const { row } = await connectSignedIn({ ...sshRig(), FAKE_SSH_SYSTEMD: "1" });
  await expect(row.getByTestId("ssh-host-runs-as")).toHaveText(/^Runs as a service: restarts on reboot/);
  await inst!.page.screenshot({ path: join(SHOTS, "runs-as-service.png") });

  // This Mac goes away; the remote reboots: its server dies, then systemd starts the unit at boot.
  await disposeInstances([inst]);
  inst = undefined;
  const before = remoteRun("box");
  const down = await stopRemoteServer("box");
  expect(down.pidGone && down.openPorts.length === 0, JSON.stringify(down)).toBe(true);
  expect(remoteSystemctl("box", "is-active", REMOTE_UNIT).stdout.trim()).toBe("inactive");
  expect(remoteSystemctl("box", "start", REMOTE_UNIT).status).toBe(0);

  // The server is back on its ports with no app running.
  const back = remoteSystemctl("box", "show", "-p", "MainPID", "--value", REMOTE_UNIT).stdout.trim();
  expect(Number(back)).toBeGreaterThan(0);
  expect(Number(back)).not.toBe(before.pid);
  for (const p of before.ports) await expect.poll(() => answers(p), { timeout: CONNECT_MS }).toBe(true);
  writeFileSync(join(root, "remote", "box", ".aftermath", "run", "pid"), back);
});

test("ssh-host-without-linger-says-it-runs-until-the-remote-restarts-and-why", async () => {
  test.setTimeout(300_000);
  const { row } = await connectSignedIn({ ...sshRig(), FAKE_SSH_SYSTEMD: "1", FAKE_SSH_LINGER: "refuse" });
  await expect(row.getByTestId("ssh-host-runs-as")).toHaveText(/^Runs until the remote restarts/);
  await expect(row.getByTestId("ssh-host-runs-as")).toContainText("linger");
  // Without linger a user unit would stop with the SSH session: it runs detached, no unit written.
  expect(existsSync(join(root, "remote", "box", ".config", "systemd", "user", `${REMOTE_UNIT}.service`))).toBe(false);
  await inst!.page.screenshot({ path: join(SHOTS, "runs-until-restart.png") });
});

test("ssh-host-with-no-service-manager-runs-detached-and-says-why", async () => {
  test.setTimeout(300_000);
  const { row } = await connectSignedIn(sshRig());
  // Detached, with the reason after it (no systemd user session, or launchd refused the agent).
  await expect(row.getByTestId("ssh-host-runs-as")).toHaveText(/^Runs until the remote restarts \(detached process\): \S/);
  expect(existsSync(join(root, "remote", "box", ".config", "systemd", "user", `${REMOTE_UNIT}.service`))).toBe(false);
});

test("ssh-host-turn-finishes-while-the-tunnel-is-down", async () => {
  test.setTimeout(420_000);
  const env = sshRig();
  api = await startFakeAnthropic(REMOTE_API_KEY);
  mkdirSync(join(root, "remote", "box", ".claude"), { recursive: true });
  writeFileSync(join(root, "remote", "box", ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: `printf ${REMOTE_API_KEY}`, env: { ANTHROPIC_BASE_URL: api.url } }));
  // The model's answer is held until the test lets it go: the turn is mid-flight while the tunnel drops.
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => (release = r));
  let asked = false;
  api.respond(() => {
    asked = true;
    return held.then(() => ({ kind: "text" as const, text: "finished while the tunnel was down" }));
  });
  const { hostId } = await connectSignedIn({ ...env, FAKE_SSH_SYSTEMD: "1", FAKE_SSH_DOWN_FILE: join(root, "network-down") });
  const repo = join(root, "remote", "box", "repo");
  mkdirSync(repo, { recursive: true });
  expect(spawnSync("sh", ["-c", "git init -q && git -c user.name=e2e -c user.email=e2e@example.com commit -q --allow-empty -m init"], { cwd: repo }).status).toBe(0);
  const remote = await openRemoteWindow(inst!, hostId);
  const s = await proxySession(remote, hostId);
  let threadId = "";
  try {
    const project = (await s.call("AddProject", { path: repo })) as { ok: boolean; value: { id: string } };
    const thread = (await s.call("CreateThread", { projectId: project.value.id, agent: "claude", model: "haiku", permissionMode: "auto", title: "Through the drop" })) as {
      ok: boolean;
      value: { id: string };
    };
    threadId = thread.value.id;
    expect((await s.call("SendMessage", { threadId, text: "keep going without me" })).ok).toBe(true);
  } finally {
    s.close();
  }
  await expect.poll(() => asked, { timeout: INSTALL_MS }).toBe(true);

  // The network to the remote goes down (no new ssh connects) and the tunnel drops mid-turn.
  writeFileSync(join(root, "network-down"), "");
  for (const t of tunnels()) if (alive(t.pid)) process.kill(t.pid, "SIGKILL");
  release();
  const remoteDb = join(root, "remote", "box", ".aftermath", "data", "aftermath.db");
  const completed = () => {
    const db = new DatabaseSync(remoteDb, { readOnly: true });
    try {
      return (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND type = 'turn-completed'").get(threadId) as { n: number }).n;
    } finally {
      db.close();
    }
  };
  await expect.poll(completed, { timeout: INSTALL_MS }).toBe(1);
  expect(tunnels().filter((t) => alive(t.pid))).toEqual([]);

  // The network comes back: this Mac reconnects and shows the finished turn.
  rmSync(join(root, "network-down"));
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: INSTALL_MS });
  const chat = await openThreadPanel(remote, { id: threadId, title: "Through the drop" });
  await expect(chat).toContainText("finished while the tunnel was down", { timeout: CONNECT_MS });
  await remote.screenshot({ path: join(SHOTS, "turn-through-the-drop.png") });
});

test("ssh-host-remove-stops-the-service-there", async () => {
  test.setTimeout(300_000);
  const { panel, row, machine } = await connectSignedIn({ ...sshRig(), FAKE_SSH_SYSTEMD: "1" });
  const { pid } = remoteRun("box");
  await row.getByTestId("ssh-host-remove").click();
  await inst!.page.getByTestId("ssh-host-remove-stop").click();
  await expect(row).toHaveAttribute("data-state", "not-connected", { timeout: CONNECT_MS });
  await expect(machine).toHaveCount(0, { timeout: CONNECT_MS });
  await expect.poll(() => alive(pid), { timeout: CONNECT_MS }).toBe(false);
  expect(existsSync(join(root, "remote", "box", ".config", "systemd", "user", `${REMOTE_UNIT}.service`))).toBe(false);
  // Its data stays there.
  expect(existsSync(join(root, "remote", "box", ".aftermath", "data", "aftermath.db"))).toBe(true);
  await expect(panel.getByTestId("ssh-hosts")).toBeVisible();
});

test("ssh-host-remove-can-leave-the-server-running", async () => {
  test.setTimeout(300_000);
  const { row, machine } = await connectSignedIn({ ...sshRig(), FAKE_SSH_SYSTEMD: "1" });
  const { pid, ports } = remoteRun("box");
  await row.getByTestId("ssh-host-remove").click();
  await inst!.page.getByTestId("ssh-host-remove-keep").click();
  await expect(row).toHaveAttribute("data-state", "not-connected", { timeout: CONNECT_MS });
  await expect(machine).toHaveCount(0, { timeout: CONNECT_MS });
  expect(alive(pid)).toBe(true);
  for (const p of ports) expect(await answers(p)).toBe(true);
  expect(remoteSystemctl("box", "is-active", REMOTE_UNIT).stdout.trim()).toBe("active");
});
