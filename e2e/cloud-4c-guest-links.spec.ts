// Cloud 4c: per-chat guest links, on the real built app with the scripted agent (its echo). The
// owner makes a link from the chat's menu; a guest browser (an Electron window with its own
// cookie jar, as another browser would have) opens it, reads the chat and proposes a message; the
// owner sees it held with Send / Dismiss and sends it; it becomes a turn attributed "guest via
// <owner>". A second browser is refused the link, and the guest cannot reach GetDiff.
//
// How this can fail (written before the test):
// - the link opens in a second browser too (no one-browser binding), or not at all in the first;
// - the guest page shows tool calls, diffs or anything but the people's and the agent's text;
// - a guest's message starts a turn by itself, before the owner's Send;
// - Send does not make it a turn, or the turn is not attributed "guest via <owner>";
// - the guest's caller reaches an RPC beyond the read + propose pair (GetDiff answers);
// - a revoked link keeps working in the bound browser.
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import { sendAndWait } from "./helpers/phase10";
import { disposeTracker, newTracker, openThreadPanel, p11, setupP10, threadOf, UI_MS } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const TITLE = "cloud-4c-guest-links";
/** Mirrors `GUEST_RPC_PATH` (E2E does not import the app). */
const GUEST_RPC_PATH = "/guest-api/rpc";
const PROPOSAL = "guest proposal please";

test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/** A browser of its own: a window on an in-memory session (its own cookies), loading `url`. */
const openBrowser = async (app: ElectronApplication, partition: string, url: string): Promise<Page> => {
  const next = app.waitForEvent("window");
  await app.evaluate(
    ({ BrowserWindow }, [p, u]) => {
      const w = new BrowserWindow({ show: false, width: 800, height: 700, webPreferences: { partition: p, sandbox: true, contextIsolation: true, backgroundThrottling: false } });
      void w.loadURL(u!);
    },
    [partition, url] as const,
  );
  return next;
};

/** One RPC from the guest's page, as the page itself calls it (its cookie, its link). */
const guestRpc = (page: Page, tag: string, payload: unknown) =>
  page.evaluate(
    async ([path, t, p]) => {
      const claim = await fetch("/guest-api/claim", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: location.pathname.split("/").pop() }),
      });
      const { linkId } = (await claim.json()) as { linkId: string };
      const r = await fetch(`${path}?link=${linkId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ _tag: "Request", id: "9", tag: t, payload: p, headers: [] }),
      });
      return { status: r.status, body: r.ok ? await r.text() : "" };
    },
    [GUEST_RPC_PATH, tag, payload] as const,
  );

test("cloud-4c-guest-link-propose-owner-sends-no-diff", async () => {
  test.setTimeout(150_000);
  const e = await setupP10(tr);
  const thread = await threadOf(e.page, e.projectId, TITLE);
  const panel = await openThreadPanel(e.page, thread);
  await sendAndWait(e.page, e.dataDir, panel, thread.id, "hello from the owner");

  // The header's Share says who reads the thread now: nobody else, until it is shared.
  await panel.getByTestId("thread-share-button").click();
  const share = e.page.getByTestId("share-menu");
  await expect(share.getByTestId("share-private")).toContainText("Only you", { timeout: UI_MS });
  await screenshot(e.page, TITLE, "share-private");
  await e.page.keyboard.press("Escape");

  // The owner makes a link (24 h by default) from the chat's menu.
  await panel.getByTestId("chat-menu").click();
  await e.page.getByTestId("guest-link-open").click();
  const dialog = e.page.getByTestId("guest-link-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await expect(dialog.getByTestId("guest-link-hours")).toHaveValue("24");
  await dialog.getByTestId("guest-link-create").click();
  // Remote access is off in this app: no address another device reaches, so the dialog says so and
  // offers only this Mac's own link, labelled as such (never a loopback link passed off as shareable).
  await expect(dialog.getByTestId("guest-link-unreachable")).toContainText("Turn on Remote access", { timeout: UI_MS });
  await expect(dialog.getByTestId("guest-link-url")).toHaveCount(0);
  await expect(dialog.getByText("This Mac only")).toBeVisible();
  const url = await dialog.getByTestId("guest-link-url-local").inputValue({ timeout: UI_MS });
  expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/guest\/[A-Za-z0-9_-]{20,}$/);
  await screenshot(e.page, TITLE, "link");
  await e.page.keyboard.press("Escape");

  // With a live link Share says so, and no longer "Only you".
  await panel.getByTestId("thread-share-button").click();
  await expect(share.getByTestId("share-linked")).toBeVisible({ timeout: UI_MS });
  await expect(share.getByTestId("share-private")).toContainText("Nobody else on the project");
  await expect(share.getByTestId("share-private")).toHaveAttribute("aria-checked", "true");
  await share.getByTestId("share-copy-link").click();
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  await e.page.keyboard.press("Escape");

  // The first browser opens it: the chat's text, no tool calls.
  const guest = await openBrowser(e.app, "guest-a", url);
  await expect(guest.getByTestId("guest-title")).toHaveText(TITLE, { timeout: UI_MS });
  await expect(guest.getByTestId("guest-lines")).toContainText("hello from the owner");
  await expect(guest.getByTestId("guest-reply").first()).toBeVisible();
  // The page's own files and fonts load under its content policy.
  await expect.poll(() => guest.evaluate(() => document.fonts.check("14px Inter Variable") && [...document.fonts].some((f) => f.status === "loaded"))).toBe(true);
  await screenshot(guest, TITLE, "guest");

  // A second browser is refused.
  const other = await openBrowser(e.app, "guest-b", url);
  await expect(other.getByTestId("guest-status")).toContainText("already open in another browser", { timeout: UI_MS });
  await expect(other.getByTestId("guest-input")).toBeHidden();
  await other.close();

  // The guest cannot reach GetDiff or SubscribeThread (or anything beyond the pair): the guard's
  // bare NotFound { what: "rpc", id: <tag> }, with valid payloads so the refusal is the guard's.
  const diff = await guestRpc(guest, "GetDiff", { threadId: thread.id });
  expect(diff.status).toBe(200);
  expect(diff.body).toContain("NotFound");
  expect(diff.body).toContain('"id":"GetDiff"');
  expect(diff.body).not.toContain("Success");
  const subscribe = await guestRpc(guest, "SubscribeThread", { threadId: thread.id, afterSeq: 0 });
  expect(subscribe.status).toBe(200);
  expect(subscribe.body).toContain("NotFound");
  expect(subscribe.body).toContain('"id":"SubscribeThread"');
  expect(subscribe.body).not.toContain("hello from the owner");
  // The pair itself still answers this browser.
  const read = await guestRpc(guest, "GuestReadChat", {});
  expect(read.body).toContain("Success");

  // The guest proposes: it waits; no turn starts.
  const turnsBefore = await panel.getByTestId("message-user-text").count();
  await guest.getByTestId("guest-input").fill(PROPOSAL);
  await guest.getByTestId("guest-send").click();
  await expect(guest.getByTestId("guest-waiting")).toHaveText(PROPOSAL, { timeout: UI_MS });
  const held = panel.getByTestId("held-guest-message");
  await expect(held).toHaveCount(1, { timeout: UI_MS });
  await expect(held.getByTestId("held-guest-message-text")).toHaveText(PROPOSAL);
  expect(await panel.getByTestId("message-user-text").count()).toBe(turnsBefore);
  await screenshot(e.page, TITLE, "held");

  // The owner sends: it becomes a turn, attributed "guest via <owner>".
  await held.getByTestId("held-guest-send").click();
  await expect(held).toHaveCount(0, { timeout: UI_MS });
  await expect(panel.getByTestId("message-user-text").filter({ hasText: PROPOSAL })).toHaveCount(1, { timeout: UI_MS });
  await expect(panel.getByTestId("message-actor").last()).toContainText("guest via ", { timeout: UI_MS });
  // The guest sees it posted (no longer waiting).
  await expect(guest.getByTestId("guest-waiting")).toHaveCount(0, { timeout: UI_MS });
  await expect(guest.getByTestId("guest-lines")).toContainText(PROPOSAL);
  await screenshot(e.page, TITLE, "sent");

  // Revoked: the bound browser's next read is refused.
  await panel.getByTestId("chat-menu").click();
  await e.page.getByTestId("guest-link-open").click();
  await dialog.getByTestId("guest-link-revoke").first().click();
  await expect(dialog.getByTestId("guest-link-revoke")).toHaveCount(0, { timeout: UI_MS });
  await e.page.keyboard.press("Escape");
  await expect(guest.getByTestId("guest-status")).toContainText("expired or was revoked", { timeout: UI_MS });
  await guest.close();
});
