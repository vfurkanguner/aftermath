import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { WebSocketServer } from "ws";
import { expectCssInEveryTheme } from "./helpers/design-system";
import { launchApp, type Launched } from "./helpers/launch";
import { FIXTURES_DIR } from "./helpers/project";

/*
 * Cloud 2: one Machines list. The sidebar's Machines entry opens Settings → Machines, which lists this
 * Mac with an honest state (never "Offline" or "Unknown" for itself) and no route or Forget. "Add a
 * machine" offers a cloud host (Cloud 3: a name and Create), an own server (its pair link) and
 * another Mac (the pairing dialog). A pasted line that is not a pair link says so; a well-formed link
 * on a Mac that is not signed in says to sign in first (the server is bound to an account), before
 * anything is dialed. Then the staged check against local fake cloud hosts (rows seeded as
 * `ConnectMachine` stores them): one where nothing listens stops at the network step with what the
 * OS said and a fix; one that accepts the WebSocket but never answers the handshake stops at the
 * host step. Noise admission, host tokens and the identity-change fingerprints are covered against
 * a real fake host in `packages/server/src/machines/fake-cloud-host.test.ts`.
 */

const UI_MS = 10_000;
const CONNECT_MS = 30_000;
const SHOTS = join(import.meta.dirname, "artifacts", "cloud-2-machines");

let app: Launched | null = null;
test.afterEach(async () => {
  await app?.cleanup().catch(() => undefined);
  app = null;
});

test("cloud2-machines-list-and-add", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
  const { page } = app;
  await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });

  // Machines in the sidebar's footer opens Settings on the Machines tab.
  await page.getByTestId("sidebar-footer").getByTestId("open-machines").click();
  const panel = page.locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await expect(panel).toHaveAttribute("data-tab", "machines");
  const section = panel.getByTestId("settings-machines");
  await expect(section).toBeVisible();

  // This Mac: listed first, a state of its own threads (idle: Online), no route chip, no Forget.
  const mine = section.locator('[data-testid="machine-row"][data-kind="this-mac"]');
  await expect(mine).toHaveCount(1, { timeout: UI_MS });
  await expect(mine).toHaveAttribute("data-state", /^(done|working|waiting)$/, { timeout: UI_MS });
  await expect(mine.getByTestId("machine-state")).toHaveText(/^(Online|Working|Waiting for you)$/);
  await expect(mine.getByTestId("machine-subtitle")).toHaveText("This Mac");
  await expect(mine.getByTestId("machine-route")).toHaveCount(0);
  await expect(page.getByTestId("machine-remove")).toHaveCount(0);
  await expect(mine.getByTestId("machine-diagnose")).toHaveCount(0);
  // Alone, its card shows how busy it is, and the ways to add another machine follow.
  await expect(mine.getByTestId("machine-meter").first()).toContainText("Memory", { timeout: UI_MS });
  await expect(mine.getByTestId("machine-meter").nth(1)).toContainText(/Load \d+\.\d on \d+ cores/);
  await expect(section.getByTestId("machines-empty")).toContainText("Your own server");
  await page.screenshot({ path: join(SHOTS, "list.png") });

  // Cloud host alone: only that, no server link.
  await section.getByTestId("machines-add-cloud").click();
  await expect(page.getByTestId("add-device-dialog").getByTestId("add-cloud-name")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("add-device-dialog").getByTestId("add-server-link")).toHaveCount(0);
  await page.screenshot({ path: join(SHOTS, "add-cloud.png") });

  // Back: the one "Add a device" flow (UI 14), three choices.
  await page.getByTestId("add-device-dialog").getByTestId("add-device-back").click();
  const dialog = page.getByTestId("add-device-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-path", "choose");
  await expect(dialog.getByTestId("add-device-phone")).toContainText("iPhone");
  await expect(dialog.getByTestId("add-device-mac")).toContainText("Another Mac");
  await expect(dialog.getByTestId("add-device-server")).toContainText("Server or cloud");

  // Server or cloud: an own server's pair link, with a way to a cloud host (Cloud 3: a name and
  // Create). This Mac is not signed in: the cloud host says so, and nothing is added (a cloud host
  // belongs to an account; the control plane is never asked).
  await dialog.getByTestId("add-device-server").click();
  await expect(dialog).toHaveAttribute("data-step", "link", { timeout: UI_MS });
  await expect(dialog).toContainText("Add your own server");
  await page.screenshot({ path: join(SHOTS, "add-server.png") });
  await dialog.getByTestId("add-device-use-cloud").click();
  await expect(dialog).toHaveAttribute("data-path", "cloud", { timeout: UI_MS });
  await expect(dialog.getByTestId("add-cloud-name")).toBeVisible({ timeout: UI_MS });
  await expect(dialog).toContainText("wakes when you open it, in about a minute");
  await dialog.getByTestId("add-cloud-name").fill("Team box");
  await dialog.getByTestId("add-cloud-create").click();
  await expect(dialog.getByTestId("add-cloud-error")).toHaveText("Sign in on this Mac first: cloud hosts belong to your account.", { timeout: UI_MS });
  await expect(section.getByTestId("machine-row")).toHaveCount(1);
  await expect(section.getByTestId("cloud-usage")).toHaveCount(0);
  await dialog.getByTestId("add-device-back").click();
  await dialog.getByTestId("add-device-server").click();
  const link = dialog.getByTestId("add-server-link");
  await expect(link).toBeVisible();
  await expect(dialog.getByTestId("add-server-go")).toBeDisabled();
  // Own server: a line that is not a pair link is refused as such.
  await link.fill("hello there");
  await dialog.getByTestId("add-server-go").click();
  await expect(dialog.getByTestId("add-server-error")).toHaveText("That isn't a server pair link.", { timeout: UI_MS });

  // A well-formed pair link on a Mac that is not signed in: sign in first (nothing is dialed).
  const noisePub = Buffer.alloc(32, 7).toString("base64url");
  await link.fill(`aftermath://server?h=abcdefghijklmnop&k=${noisePub}&a=127.0.0.1%3A9&c=ABCD-2345`);
  await expect(dialog.getByTestId("add-server-error")).toHaveCount(0);
  await dialog.getByTestId("add-server-go").click();
  await expect(dialog.getByTestId("add-server-error")).toHaveText(/Sign in on this Mac first/, { timeout: UI_MS });
  await page.screenshot({ path: join(SHOTS, "add-server-not-signed-in.png") });
  // Nothing was added: still only this Mac.
  await expect(section.getByTestId("machine-row")).toHaveCount(1);

  // Back to the choice, then Another Mac: the Macs found and the address field, at once.
  await dialog.getByTestId("add-device-back").click();
  await expect(dialog).toHaveAttribute("data-path", "choose");
  await dialog.getByTestId("add-device-mac").click();
  await expect(dialog).toHaveAttribute("data-step", "find", { timeout: UI_MS });
  await expect(dialog.getByTestId("connect-address")).toBeVisible({ timeout: UI_MS });
  await dialog.getByTestId("add-device-close").click();
  await expect(dialog).toHaveCount(0);
});

// ---------------------------------------------------------------- the diagnosis against local fake cloud hosts

const DB_FILE = "aftermath.db";

/** A free loopback port nothing listens on (bound, then released). */
const closedPort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createTcpServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/**
 * A local fake cloud host's public endpoint: it accepts the WebSocket on `/noise` and then says
 * nothing (it never answers the Noise handshake), like a host whose Aftermath hung.
 */
const silentHost = async (): Promise<{ port: number; close: () => Promise<void> }> => {
  const server: Server = createServer((req) => req.socket.destroy());
  const wss = new WebSocketServer({ server, path: "/noise" });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((ok) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => ok());
      }),
  };
};

/**
 * A cloud host row as `ConnectMachine` stores it: kind `cloud`, a direct route, the host's pinned
 * Noise static. The device key is not one this Mac's data key opens (the check's host step then
 * cannot finish a handshake), which is what these hosts are for: the device and network steps.
 */
const seedCloudHost = (dataDir: string, row: { hostId: string; name: string; port: number }): void => {
  const db = new DatabaseSync(join(dataDir, DB_FILE));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT INTO paired_hosts (host_id, name, host_pub, device_id, device_key_sealed, last_addresses, paired_as, paired_at, host_noise_pub, machine_kind)
       VALUES (?, ?, ?, ?, ?, ?, 'owner', ?, ?, 'cloud')`,
    ).run(
      row.hostId,
      row.name,
      Buffer.alloc(32, 9).toString("base64url"),
      "device-e2e",
      "not-a-sealed-key",
      JSON.stringify([{ address: "127.0.0.1", port: row.port, kind: "direct" }]),
      new Date().toISOString(),
      Buffer.alloc(32, 7).toString("base64url"),
    );
  } finally {
    db.close();
  }
};

test("cloud2-machines-diagnosis-fake-hosts", async () => {
  test.setTimeout(120_000);
  mkdirSync(SHOTS, { recursive: true });
  const silent = await silentHost();
  try {
    app = await launchApp({ AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES_DIR });
    const { page, dataDir } = app;
    await expect(page.getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
    seedCloudHost(dataDir, { hostId: "downhostaaaaaaaa", name: "down-box", port: await closedPort() });
    seedCloudHost(dataDir, { hostId: "silenthostaaaaaa", name: "silent-box", port: silent.port });

    await page.getByTestId("sidebar-footer").getByTestId("open-machines").click();
    const section = page.locator('[data-testid="settings-panel"][data-state="ready"]').getByTestId("settings-machines");
    await expect(section).toBeVisible({ timeout: UI_MS });

    // Never reached from here, and a cloud host is never dialed by the list (it would stay awake):
    // honestly Unknown, not connected, with a staged check and Forget.
    const down = section.locator('[data-testid="machine-row"][data-machine-id="downhostaaaaaaaa"]');
    await expect(down).toBeVisible({ timeout: UI_MS });
    await expect(down).toHaveAttribute("data-kind", "cloud");
    await expect(down).toHaveAttribute("data-state", "unknown");
    await expect(down).toHaveAttribute("data-route", "none");
    await expect(down.getByTestId("machine-state")).toHaveText("Unknown");
    await expect(down.getByTestId("machine-route")).toHaveCount(0);
    await expect(down.getByTestId("machine-subtitle")).toHaveText("Cloud host · Never reached from here");
    await expect(down.getByTestId("machine-open")).toBeVisible();
    // Settings-machines-offline.dc.html: a card each, Open 28 high at 12 px, in every theme.
    await expectCssInEveryTheme(page, [
      [down, "border-top-width", "1px"],
      [down.getByTestId("machine-open"), "height", "28px"],
      [down.getByTestId("machine-open"), "font-size", "12px"],
    ]);
    // Remove sits in the row's More menu (UI v2).
    await down.getByTestId("machine-more").click();
    await expect(page.getByTestId("machine-remove")).toBeVisible();
    await down.getByTestId("machine-more").click();

    // Nothing listens: the network step names the address and what the OS said, with a fix;
    // the steps after it are left out.
    await down.getByTestId("machine-more").click();
    await page.getByTestId("machine-diagnose").click();
    const diagnosis = page.getByTestId("machine-diagnosis");
    await expect(diagnosis).toBeVisible({ timeout: UI_MS });
    const stage = (name: string) => diagnosis.locator(`[data-testid="diagnosis-stage"][data-stage="${name}"]`);
    await expect(stage("network")).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
    await expect(stage("device")).toHaveAttribute("data-status", "ok");
    await expect(stage("network")).toContainText("connection refused");
    await expect(stage("network")).toContainText("127.0.0.1:");
    await expect(stage("network").getByTestId("diagnosis-fix")).toContainText("firewall");
    await expect(stage("host")).toHaveCount(0);
    await expect(stage("aftermath")).toHaveCount(0);
    await expect(diagnosis.getByTestId("diagnosis-identity")).toHaveCount(0);
    await page.screenshot({ path: join(SHOTS, "diagnosis-refused.png") });
    await diagnosis.getByTestId("diagnosis-close").click();
    await expect(diagnosis).toHaveCount(0);

    // The fake host answers the WebSocket but never the handshake: reached, then stopped at the host.
    const quiet = section.locator('[data-testid="machine-row"][data-machine-id="silenthostaaaaaa"]');
    await quiet.getByTestId("machine-more").click();
    await page.getByTestId("machine-diagnose").click();
    await expect(diagnosis).toBeVisible({ timeout: UI_MS });
    await expect(stage("host")).toHaveAttribute("data-status", "failed", { timeout: 20_000 });
    await expect(stage("device")).toHaveAttribute("data-status", "ok");
    await expect(stage("network")).toHaveAttribute("data-status", "ok");
    await expect(stage("network")).toHaveAttribute("title", `Reached 127.0.0.1:${silent.port}.`);
    await expect(stage("host").getByTestId("diagnosis-fix")).not.toHaveText("");
    await expect(stage("aftermath")).toHaveCount(0);
    await page.screenshot({ path: join(SHOTS, "diagnosis-host.png") });
    await diagnosis.getByTestId("diagnosis-close").click();
    await expect(diagnosis).toHaveCount(0);

    // Remove asks first and says what stays; Cancel keeps it, then it leaves the list.
    await down.getByTestId("machine-more").click();
    await page.getByTestId("machine-remove").click();
    const leave = page.getByTestId("machine-leave-dialog");
    await expect(leave).toContainText(/Remove .+\?/, { timeout: UI_MS });
    await expect(leave).toContainText("Its files and threads stay on it");
    await page.screenshot({ path: join(SHOTS, "remove.png") });
    await leave.getByTestId("machine-leave-cancel").click();
    await expect(leave).toHaveCount(0, { timeout: UI_MS });
    await expect(down).toBeVisible();
    await down.getByTestId("machine-more").click();
    await page.getByTestId("machine-remove").click();
    await leave.getByTestId("machine-leave-confirm").click();
    await expect(down).toHaveCount(0, { timeout: UI_MS });
    await expect(quiet).toBeVisible();
  } finally {
    await silent.close();
  }
});
