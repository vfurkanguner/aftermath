import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, cpSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { launchApp, type Launched } from "./helpers/launch";
import { FIXTURES_DIR } from "./helpers/project";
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
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const INSTALL_MS = 120_000;
const SHIM = join(repoRoot, "e2e/fixtures/fake-ssh/ssh.mjs");
const SERVER = join(repoRoot, "packages/server");
const SHOTS = join(import.meta.dirname, "artifacts", "ssh-hosts");

let app: Launched | null = null;
let root = "";
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
  // The remote servers the shim started (their pid files), then the scratch tree.
  for (const alias of ["box"]) {
    const pid = Number(readFileSafe(join(root, "remote", alias, ".aftermath/run/pid")));
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
  }
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

const readFileSafe = (p: string): string => {
  try {
    return readFileSync(p, "utf8").trim();
  } catch {
    return "";
  }
};

test("ssh-hosts-list-failures-and-connect", async () => {
  test.setTimeout(240_000);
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

  const log = join(root, "ssh.log");
  app = await launchApp({
    AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR,
    AFTERMATH_SSH_BIN: SHIM,
    AFTERMATH_SSH_CONFIG: join(sshDir, "config"),
    AFTERMATH_SSH_KNOWN_HOSTS: join(sshDir, "known_hosts"),
    AFTERMATH_SSH_SERVER_TARBALL: join(root, "server-{platform}.tar.gz"),
    FAKE_SSH_REMOTE_ROOT: join(root, "remote"),
    FAKE_SSH_LOG: log,
  });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  await page.getByTestId("rail").getByTestId("open-machines").click();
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
});
