/*
 * A design several people have open at once, on two real apps: the owner's Mac holds it, and a
 * person the project is shared with (Ayşe) opens it in the host's window on their own Mac. Each
 * sees the other's pointer and what the other took; a change by one shows on the other's canvas;
 * an undo that would take the other's work back is refused; the agent's drawing shows whose it is.
 *
 * It can fail so: the host's window cannot show the screens (they are on another Mac's loopback); a
 * change reaches the other only after a reload; the design of a chat that is not shared is listed;
 * the cursor lands in another place than it was pointed at.
 */
import { randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type CaptureBrowser, captureBrowser } from "./helpers/auth-browser";
import { stopAll as stopDnsSd } from "./helpers/dns-sd";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { createReporter } from "./helpers/report";
import { openThreadPanel } from "./helpers/phase10";
import { disposeInstances, type Instance, type InstanceName, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, openRemoteWindow, pair, proxySession, signInAccount, turnOn } from "./helpers/phase14-pairing";
import { addProjectRpc, createSharedThread, rpcValue, sendRpc, waitTurnEnd } from "./helpers/phase9";
import { target } from "./helpers/target";
import { setWindowSize, WIDE_WINDOW } from "./helpers/phase11";

const { record, writeReport, screenshot } = createReporter("side-design-live");
test.skip(target() === "packaged", "the packaged app ignores test switches: it would bind 0.0.0.0 and advertise the real service type");
const FIXTURES = join(fileURLToPath(new URL("./fixtures/agent/design-play", import.meta.url)));

let live: Instance[] = [];
let scratch = "";
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
test.afterEach(async () => {
  record(test.info().title, test.info().status ?? "unknown", test.info().duration);
  await disposeInstances(live);
  live = [];
  await issuer?.close();
  await browser?.close();
  stopDnsSd();
  if (scratch !== "") rmSync(scratch, { recursive: true, force: true });
});
test.afterAll(() => writeReport());

const screenOf = (page: Page, id: string) => page.locator(`[data-testid="design-screen"][data-screen="${id}"]`);
const nameOf = (page: Page, id: string) => screenOf(page, id).getByTestId("design-screen-name");
const inScreen = (page: Page, id: string) => page.frameLocator(`[data-screen="${id}"] [data-testid="design-frame"]`);
/** Where the mouse is on the design, from a screen's corner, in the design's own pixels. */
const fromCorner = async (page: Page, id: string, x: number, y: number): Promise<[number, number]> => {
  const box = (await screenOf(page, id).boundingBox())!;
  const scale = box.width / 390;
  return [(x - box.x) / scale, (y - box.y) / scale];
};

test("design-together", async () => {
  test.setTimeout(170_000);
  const t = "design-together";
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const auth = { issuer, browser };
  // Nobody is looked for here: a stand-in says the advert is out, so this runs where there is no `dns-sd`.
  scratch = mkdtempSync(join(tmpdir(), "aftermath-e2e-live-"));
  const dnsSd = join(scratch, "dns-sd");
  writeFileSync(dnsSd, `#!/bin/sh\necho "12:00:00.000  Got a reply for service $2.$3.: Name now registered and active"\nexec sleep 600\n`, { mode: 0o755 });
  const type = `_aftermath-e2e-${randomBytes(5).toString("hex")}._tcp`;
  const launch = (name: InstanceName) =>
    launchInstance(name, { env: { ...accountEnv(issuer!), AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_DNS_SD: dnsSd, AFTERMATH_TEST_BONJOUR_TYPE: type } });
  const [a, c] = (live = await Promise.all([launch("A"), launch("C")])) as [Instance, Instance];
  await signInAccount(auth, a, "owner");
  await signInAccount(auth, c, "ayse");
  const host = await turnOn(a);
  const projectId = await addProjectRpc(a.page, a.repo);
  await pair(auth, a, c, host, "ayse", [projectId]);

  // The owner's agent makes two designs: one in a chat shared with the project, one in a private one.
  const thread = await createSharedThread(a.page, projectId, "Shared design", { permissionMode: "auto" });
  const turn = async (id: string, prompt: string) => waitTurnEnd(a.dataDir, id, await sendRpc(a.page, id, prompt), 60_000);
  await openThreadPanel(a.page, thread);
  await turn(thread.id, "/design Checkout in three steps");
  await expect(a.page.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  const id = (await a.page.getByTestId("artifact-view").getAttribute("data-artifact-id"))!;
  await turn(thread.id, `draw ${id}`);
  await expect(inScreen(a.page, "done").locator("h1")).toHaveText("Thank you", { timeout: UI_MS });

  const remote = await openRemoteWindow(c, host.hostId);
  await setWindowSize(a.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  await openThreadPanel(remote, thread);
  await remote.getByTestId("artifact-card").last().click();
  // Their own Mac shows the host's screens.
  await expect(remote.getByTestId("design-screen")).toHaveCount(3, { timeout: UI_MS });
  await expect(inScreen(remote, "cart").locator("h1")).toHaveText("Your cart", { timeout: UI_MS });
  const asked = await proxySession(remote, host.hostId);
  const listed = async (): Promise<string[]> => {
    const r = await asked.call("ListArtifacts", { projectId });
    return r.ok ? (r.value as { id: string }[]).map((x) => x.id) : [r.tag];
  };
  expect(await listed()).toEqual([id]);

  // Each is there for the other; the agent that has just drawn shows too, for a while.
  const ayse = a.page.getByTestId("design-peer").and(a.page.getByTitle("Ayşe", { exact: true }));
  await expect(ayse).toBeVisible({ timeout: UI_MS });
  await expect(remote.getByTestId("design-peer").and(remote.getByTitle("Owner", { exact: true }))).toBeVisible();
  // A new window is small: the whole design in view first.
  await remote.getByTestId("design-canvas").press("Shift+!");
  await expect(nameOf(remote, "payment")).toBeInViewport();
  const box = (await screenOf(remote, "payment").boundingBox())!;
  await remote.mouse.move(box.x + 10, box.y + 10);
  await remote.mouse.move(box.x + box.width / 2, box.y + box.height / 4, { steps: 4 });
  const cursor = a.page.getByTestId("design-peer-cursor");
  await expect(cursor).toContainText("Ayşe");
  const there = await fromCorner(remote, "payment", box.x + box.width / 2, box.y + box.height / 4);
  await expect
    .poll(async () => {
      const at = (await cursor.boundingBox())!;
      const here = await fromCorner(a.page, "payment", at.x, at.y);
      return Math.max(Math.abs(here[0] - there[0]), Math.abs(here[1] - there[1]));
    })
    .toBeLessThan(8);
  await nameOf(remote, "payment").click();
  await expect(a.page.locator('[data-testid="design-peer-screen"][data-screen="payment"]')).toBeVisible();
  await screenshot(a.page, t, "owner");
  await screenshot(remote, t, "person");

  // A change by one shows on the other's canvas: a name, then the page itself.
  await remote.getByTestId("design-canvas").press("Enter");
  await remote.getByTestId("design-name-box").fill("Card");
  await remote.getByTestId("design-name-box").press("Enter");
  await expect(nameOf(a.page, "payment")).toHaveText("Card", { timeout: UI_MS });
  const canvas = a.page.getByTestId("design-canvas");
  await canvas.press("Meta+f");
  await a.page.getByTestId("design-find-text").fill("Your cart");
  await a.page.getByTestId("design-find-to").fill("Basket");
  await a.page.getByTestId("design-replace").click();
  await expect(inScreen(remote, "cart").locator("h1")).toHaveText("Basket", { timeout: UI_MS });
  await a.page.getByTestId("design-find-text").press("Escape");

  // The owner's way back would take the other's change with it: refused once there is one.
  await nameOf(remote, "payment").click();
  await remote.getByTestId("design-canvas").press("Shift+L");
  await expect(nameOf(a.page, "payment").getByLabel("Locked")).toBeVisible({ timeout: UI_MS });
  await canvas.press("Meta+z");
  await expect(a.page.getByText("Someone else changed the design after that.")).toBeVisible();
  await expect(inScreen(a.page, "cart").locator("h1")).toHaveText("Basket");

  // Gone when they leave; a chat no longer shared takes its design with it.
  await remote.getByTestId("artifact-back").click();
  await expect(ayse).toHaveCount(0, { timeout: UI_MS });
  await rpcValue(a.page, "SetThreadShared", { threadId: thread.id, shared: false });
  expect(await listed()).toEqual([]);
  asked.close();
});
