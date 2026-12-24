import { createDecipheriv, createPrivateKey, type KeyObject } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, type Locator, type Page } from "@playwright/test";
import WebSocket from "ws";
import type { CaptureBrowser } from "./auth-browser";
import { streamValues } from "./board";
import { FAKE_ACCOUNTS, type FakeAccountName, type FakeIssuer } from "./fake-oidc";
import { DATA_KEY_FILE, type Instance, KEYCHAIN_DIR, openStandIn, STAND_IN_KEY_FILE, UI_MS } from "./phase14";
import { openSettings } from "./phase9";

/**
 * Settings › Machines › add another Mac: the dialog with the Macs found and the address field (it needs
 * no remote access on this Mac). `panel` is the open settings panel.
 */
export const openAddMac = async (page: Page, panel: Locator): Promise<Locator> => {
  await panel.locator('[data-testid="settings-tab"][data-tab="machines"]').click();
  const first = panel.getByTestId("machines-add-mac");
  const more = panel.getByTestId("machines-add");
  await expect(first.or(more)).toBeVisible({ timeout: UI_MS });
  const dialog = page.getByTestId("add-device-dialog");
  if (await first.isVisible()) await first.click();
  else {
    await more.click();
    await dialog.getByTestId("add-device-mac").click();
  }
  await expect(dialog).toHaveAttribute("data-path", "mac", { timeout: UI_MS });
  await expect(dialog).toHaveAttribute("data-step", "find", { timeout: UI_MS });
  return dialog;
};

/** Settings › Remote access: a device's or person's "…" menu, open. */
export const openDeviceMenu = async (row: Locator): Promise<Locator> => {
  await row.getByTestId("remote-device-more").first().click();
  const menu = row.page().getByTestId("remote-device-menu");
  await expect(menu).toBeVisible({ timeout: UI_MS });
  return menu;
};

/** Settings › Remote access › Advanced, unfolded: the address, the port, notifications, the access log, Reset identity. */
export const openAdvanced = async (section: Locator): Promise<void> => {
  const toggle = section.getByTestId("remote-advanced-toggle");
  await expect(toggle).toBeVisible({ timeout: UI_MS });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
};

/** Signing in turns remote access on by itself; when it did not, "Turn on" does. Resolves with it on. */
export const ensureOn = async (section: Locator): Promise<void> => {
  const toggle = section.getByTestId("remote-access-switch");
  await expect(toggle).toBeEnabled({ timeout: UI_MS });
  const auto = await expect(toggle)
    .toHaveAttribute("data-checked", "true", { timeout: AUTO_ON_MS })
    .then(() => true, () => false);
  if (!auto) await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
};

/*
 * Phase 14's real pairing, in one place (remote-access Tasks 5/6 built the flow; Task 11 review
 * M7): an Aftermath account sign-in through the fake auth Worker (spec 2026-12-11: the app is
 * launched with `AFTERMATH_AUTH_URL` = `issuer.authUrl`), remote access turned on, one pairing through
 * the UI (typed address, the client's account round, both sides confirm, the owner ticks grants and
 * approves), the client's own sealed device key opened, and a raw RPC socket through a client's
 * own `/remote/<hostId>/rpc` proxy. Specs that restate these steps should import them from here.
 */

/** Copy the flow shows (spec, exact), restated from Tasks 5/6. */
export const COPY_PAIR_A_DEVICE = "Pair a device";
export const COPY_SIGN_IN_ACCOUNT = "Sign in";
export const COPY_CONNECT = "Connect";
export const PAGE_SIGNED_IN = "You're signed in to Aftermath";
/** Plan-chosen: the ceremony page after the pairing's account round. */
export const PAGE_PAIR_VERIFIED = "Your Aftermath account confirmed you";
/** The desktop main's capture of URLs it would open externally (`AFTERMATH_TEST_OPEN_EXTERNAL=capture`). */
export const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const DB_FILE = "aftermath.db";
/** The client proxy's routes (spec, exact). */
const PROXY_PREFIX = "/remote";
const RPC_PATH = "/rpc";
const RPC_TIMEOUT_MS = 10_000;

/** The fake auth Worker and the capture browser a pairing's account rounds go through. */
export type PairingAuth = { issuer: FakeIssuer; browser: CaptureBrowser };
export type RemoteHostView = { on: boolean; hostId: string | null; hostPub: string | null; port: number | null; hostName: string; pairing: unknown };
export type HostAddress = { hostId: string; port: number };
/** A paired device as the host knows it, with the private key its client sealed. */
export type PairedDevice = { deviceId: string; deviceKey: KeyObject; accountId: string };

const query = (inst: Instance, sql: string, ...params: (string | number)[]): Record<string, unknown>[] => {
  const db = new DatabaseSync(join(inst.dataDir, DB_FILE), { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
};

export const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

/** The env an instance needs for account sign-in: the fake Worker as its auth Worker, the browser captured. */
export const accountEnv = (issuer: FakeIssuer): Record<string, string> => ({ AFTERMATH_AUTH_URL: issuer.authUrl, AFTERMATH_TEST_OPEN_EXTERNAL: "capture" });

/** Settings → Sign-in → Sign in: a full Aftermath account sign-in as `who` through the fake Worker; Settings closed. */
export async function signInAccount(auth: PairingAuth, inst: Instance, who: FakeAccountName): Promise<void> {
  const panel = await openSettings(inst.page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section.getByTestId("sign-in-aftermath")).toHaveText(COPY_SIGN_IN_ACCOUNT, { timeout: UI_MS });
  const before = (await capturedUrls(inst)).length;
  await section.getByTestId("sign-in-aftermath").click();
  await expect.poll(() => capturedUrls(inst).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  auth.issuer.setNextLogin(who);
  const page = await auth.browser.follow((await capturedUrls(inst)).at(-1)!);
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await page.close();
  const account = FAKE_ACCOUNTS[who];
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${account.name} · ${account.email}`, { timeout: UI_MS });
  await inst.page.keyboard.press("Escape");
}

/** `WatchRemoteHost` until `until` holds; the newest matching value. */
export async function remoteHost(page: Page, until: (h: RemoteHostView) => boolean): Promise<RemoteHostView> {
  const values = (await streamValues(page, "WatchRemoteHost", {}, { until: (v) => v.some((x) => until(x as RemoteHostView)), ms: UI_MS })) as RemoteHostView[];
  const hit = [...values].reverse().find(until);
  if (hit === undefined) throw new Error(`WatchRemoteHost never matched: ${JSON.stringify(values.at(-1))}`);
  return hit;
}

/** Settings → Remote access. */
export async function remoteSection(page: Page): Promise<Locator> {
  const panel = await openSettings(page, "remote");
  const section = panel.getByTestId("settings-remote");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
}

/** How long signing in may take to turn remote access on by itself (`autoEnableForAccount`). */
const AUTO_ON_MS = 5_000;

/**
 * The host: Settings → Remote access → On; its id and LAN port as the server reports them. Signing in
 * to an account turns it on by itself, so the switch is clicked only when that did not happen: a click
 * on a switch that has just come on would turn it off.
 */
export async function turnOn(host: Instance): Promise<HostAddress> {
  const section = await remoteSection(host.page);
  await ensureOn(section);
  const view = await remoteHost(host.page, (h) => h.on);
  await host.page.keyboard.press("Escape");
  return { hostId: view.hostId!, port: view.port! };
}

/**
 * One real pairing: the host opens the window, the client types the host's address, does its
 * account round as `who`, both sides confirm, the host ticks `grants` (a person's projects) and
 * approves. Both end with Settings closed.
 */
export async function pair(auth: PairingAuth, host: Instance, client: Instance, address: HostAddress, who: FakeAccountName, grants: string[]): Promise<void> {
  const section = await remoteSection(host.page);
  const open = section.getByTestId("remote-pair-open");
  await expect(open).toHaveText(COPY_PAIR_A_DEVICE, { timeout: UI_MS });
  await open.click();
  await expect(section.getByTestId("remote-pairing-window")).toBeVisible({ timeout: UI_MS });
  await remoteHost(host.page, (h) => h.pairing !== null);

  const panel = await openSettings(client.page, "remote");
  const dialog = await openAddMac(client.page, panel);
  const urlsBefore = (await capturedUrls(client)).length;
  await dialog.getByTestId("connect-address").fill(`127.0.0.1:${address.port}`);
  await dialog.getByTestId("connect-address-go").click();
  const screen = client.page.getByTestId("pairing-screen");
  await expect.poll(() => capturedUrls(client).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(urlsBefore);
  auth.issuer.setNextLogin(who);
  const round = await auth.browser.follow((await capturedUrls(client)).at(-1)!);
  await expect(round.getByTestId("auth-result")).toHaveText(PAGE_PAIR_VERIFIED, { timeout: UI_MS });
  await round.close();
  await expect(screen).toHaveAttribute("data-phase", "code", { timeout: UI_MS });

  const prompt = host.page.getByTestId("pairing-prompt");
  await expect(prompt).toBeVisible({ timeout: UI_MS });
  for (const projectId of grants) await prompt.locator(`[data-testid="pairing-prompt-project"][data-project-id="${projectId}"]`).check();
  await screen.getByTestId("pairing-match").click();
  await expect(screen).toHaveAttribute("data-phase", "confirmed", { timeout: UI_MS });
  const approve = prompt.getByTestId("pairing-prompt-approve");
  await expect(approve).toBeEnabled({ timeout: UI_MS });
  await approve.click();
  await expect(client.page.getByTestId("add-device-done")).toBeVisible({ timeout: UI_MS });
  await expect(prompt).toBeHidden({ timeout: UI_MS });
  await client.page.getByTestId("add-device-close").click();
  await client.page.keyboard.press("Escape");
  await host.page.keyboard.press("Escape");
}

/**
 * The client's device key for its pairing with `hostId`, opened the way its server opens it (the
 * Keychain stand-in holds the data key; `paired_hosts.device_key_sealed` is `v1.<iv>.<ct>.<tag>`,
 * AES-256-GCM over the key's pkcs8 DER), with the account the host put the device on.
 */
export function deviceOf(host: Instance, client: Instance, hostId: string): PairedDevice {
  const [row] = query(client, `SELECT device_id AS deviceId, device_key_sealed AS sealed FROM paired_hosts WHERE host_id = ?`, hostId);
  if (row === undefined) throw new Error(`${client.name} has no paired_hosts row`);
  const dataKey = Buffer.from(openStandIn(join(client.keychainDir, STAND_IN_KEY_FILE), join(client.dataDir, KEYCHAIN_DIR, DATA_KEY_FILE)), "base64");
  const [version, iv, ct, tag] = String(row.sealed).split(".");
  if (version !== "v1") throw new Error(`${client.name}'s sealed device key has version ${String(version)}`);
  const decipher = createDecipheriv("aes-256-gcm", dataKey, Buffer.from(iv!, "base64url"));
  decipher.setAuthTag(Buffer.from(tag!, "base64url"));
  const der = Buffer.concat([decipher.update(Buffer.from(ct!, "base64url")), decipher.final()]);
  const [device] = query(host, `SELECT account_id AS accountId FROM paired_devices WHERE id = ?`, String(row.deviceId));
  if (device === undefined) throw new Error(`${host.name} has no paired_devices row for ${client.name}`);
  return { deviceId: String(row.deviceId), deviceKey: createPrivateKey({ key: der, format: "der", type: "pkcs8" }), accountId: String(device.accountId) };
}

/** The client: Settings → Other Macs → the host's row → Connect; the remote window, online. */
export async function openRemoteWindow(client: Instance, hostId: string): Promise<Page> {
  const panel = await openSettings(client.page, "remote");
  const row = panel.getByTestId("settings-paired-hosts").locator(`[data-testid="paired-host-row"][data-host-id="${hostId}"]`);
  await expect(row).toBeVisible({ timeout: UI_MS });
  const button = row.getByTestId("paired-host-connect");
  await expect(button).toHaveText(COPY_CONNECT);
  const opened = client.app.waitForEvent("window", { timeout: UI_MS });
  await button.click();
  const remote = await opened;
  await remote.waitForLoadState("domcontentloaded");
  await expect(remote.getByTestId("connection-chip")).toHaveAttribute("data-state", "online", { timeout: UI_MS });
  await client.page.keyboard.press("Escape");
  return remote;
}

export type ProxyExit = { ok: true; value: unknown } | { ok: false; tag: string };
export type ProxySession = { call: (tag: string, payload: unknown) => Promise<ProxyExit>; close: () => void };

/**
 * One raw RPC socket through a client's own proxy (`/remote/<hostId>/rpc?token=`, the remote
 * window's route), opened from this process with the remote window's own server URL and token: the
 * frames go client server → host, signed by the client's server, as the window's would.
 */
export async function proxySession(remote: Page, hostId: string): Promise<ProxySession> {
  const { serverUrl, token } = await remote.evaluate(() => (window as unknown as { aftermath: { serverUrl: string; token: string } }).aftermath);
  const url = new URL(`${PROXY_PREFIX}/${hostId}${RPC_PATH}`, serverUrl);
  url.protocol = "ws:";
  url.searchParams.set("token", token);
  const ws = new WebSocket(url.toString(), { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  const pending = new Map<string, (e: ProxyExit) => void>();
  ws.on("message", (data) => {
    const parsed = JSON.parse(data.toString()) as unknown;
    for (const raw of Array.isArray(parsed) ? parsed : [parsed]) {
      const m = raw as { _tag?: string; requestId?: string; values?: unknown[]; exit?: { _tag: string; value?: unknown; cause?: unknown } };
      if (m._tag === "Ping") ws.send(JSON.stringify({ _tag: "Pong" }));
      const done = pending.get(String(m.requestId));
      if (done === undefined) continue;
      if (m._tag === "Chunk") {
        pending.delete(String(m.requestId));
        ws.send(JSON.stringify({ _tag: "Interrupt", requestId: m.requestId }));
        done({ ok: true, value: m.values?.[0] });
      } else if (m._tag === "Exit" && m.exit !== undefined) {
        pending.delete(String(m.requestId));
        if (m.exit._tag === "Success") done({ ok: true, value: m.exit.value });
        else {
          const causes = (Array.isArray(m.exit.cause) ? m.exit.cause : [m.exit.cause]) as { _tag?: string; error?: { _tag?: string } }[];
          done({ ok: false, tag: causes.find((c) => c?._tag === "Fail")?.error?._tag ?? JSON.stringify(m.exit.cause).slice(0, 200) });
        }
      }
    }
  });
  let next = 0;
  const call = (tag: string, payload: unknown) =>
    new Promise<ProxyExit>((resolve, reject) => {
      const id = String(++next);
      const timer = setTimeout(() => reject(new Error(`proxied ${tag}: no answer`)), RPC_TIMEOUT_MS);
      pending.set(id, (e) => {
        clearTimeout(timer);
        resolve(e);
      });
      ws.send(JSON.stringify({ _tag: "Request", id, tag, payload, headers: [] }));
    });
  return { call, close: () => ws.close() };
}
