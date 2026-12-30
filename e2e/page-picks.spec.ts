// Selecting something on a page of the side panel's browser and showing it to the agent, on the
// real built app with a small site standing in for a project's dev server.
//
// How this can fail (written before the code):
// - a click while selecting reaches the page itself, or selects what lies under the pointer's parent;
// - the chip does not arrive, arrives in another thread, or cannot be sent without words;
// - the message lacks the element's path or its picture, or shows the raw text in the thread;
// - the page keeps its marks after the turn, or no picture of before and after shows;
// - an element that is gone leaves a chip that says nothing about it;
// - while the agent uses the page the owner cannot take it over, or the agent acts on it regardless;
// - a page whose app is not running shows an error code and no way to start it.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import type { Launched } from "./helpers/launch";
import { storedEvents } from "./helpers/phase9";
import { disposeTracker, newTracker, openColumn, openThreadPanel, p11, setupP10, setWindowSize, threadOf, UI_MS, WIDE_WINDOW, type P10Env } from "./helpers/phase11";

const { screenshot, record, writeReport } = p11;
const tr = newTracker();
const ENV = { AFTERMATH_TEST_SCRIPTED_AGENT: resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/page-picks") };

const PROFILE = (small: boolean, renamed: boolean): string => `<!doctype html><html><head><meta charset="utf-8"><title>Profile</title><style>
body{margin:0;padding:32px 28px;background:#191919;color:#e8e8e8;font:14px system-ui}
label{display:block;margin:0 0 18px;color:#a2a2a2} input{display:block;box-sizing:border-box;width:100%;height:36px;margin-top:6px;padding:0 12px;border:1px solid #383838;border-radius:7px;background:none;color:#e8e8e8}
.row{display:flex;justify-content:${small ? "flex-end" : "stretch"}} button{${small ? "height:36px;padding:0 16px" : "flex:1;height:54px"};border:0;border-radius:8px;background:#e6e6e6;font-weight:600}
</style></head><body><h1>Profile</h1><form onsubmit="return false">
<label>Name<input name="name" value="Ada Lin"></label><label>Email<input name="email" value="ada@acme.com"></label>
${renamed ? "<p>Saved on its own.</p>" : `<div class="row"><button type="button" onclick="fetch('/pressed')">Save changes</button></div>`}
</form><script>let seen;setInterval(async()=>{const s=await (await fetch('/state')).text();if(seen!==undefined&&s!==seen)location.reload();seen=s},250)</script></body></html>`;

let site: Server | null = null;
let hits: string[] = [];
let renamed = false;
/** The project's "dev server": the page follows a file the agent writes. */
const serve = async (repo: string, port = 0): Promise<number> => {
  const small = (): boolean => existsSync(join(repo, "size.txt")) && readFileSync(join(repo, "size.txt"), "utf8") === "small";
  site = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.setHeader("cache-control", "no-store");
    if (req.url === "/state") return res.end(`${small()}${renamed}`);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(PROFILE(small(), renamed));
  });
  await new Promise<void>((r) => site!.listen(port, "127.0.0.1", r));
  return (site.address() as { port: number }).port;
};
const stop = async (): Promise<void> => {
  site?.closeAllConnections();
  await new Promise<void>((r) => (site === null ? r() : site.close(() => r())));
  site = null;
};

test.beforeEach(() => {
  hits = [];
  renamed = false;
});
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await stop();
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

type App = P10Env["app"];
/** The middle of an element on the page, in the page's own pixels. */
const placeOf = (app: App, url: string, selector: string): Promise<{ x: number; y: number }> =>
  app.evaluate(async ({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(a.url));
    if (wc === undefined) throw new Error("no page");
    return (await wc.executeJavaScript(`(() => { const b = document.querySelector(${JSON.stringify(a.selector)}).getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }; })()`)) as { x: number; y: number };
  }, { url, selector });
const mouse = (app: App, url: string, points: ReadonlyArray<{ x: number; y: number }>): Promise<void> =>
  app.evaluate(async ({ webContents }, a) => {
    const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith(a.url))!;
    const [from, to] = [a.points[0]!, a.points.at(-1)!];
    const wait = () => new Promise((r) => setTimeout(r, 60));
    wc.sendInputEvent({ type: "mouseMove", ...from });
    await wait();
    wc.sendInputEvent({ type: "mouseDown", ...from, button: "left", clickCount: 1 });
    for (const p of a.points.slice(1)) {
      await wait();
      wc.sendInputEvent({ type: "mouseMove", ...p, modifiers: ["leftbuttondown"] });
    }
    await wait();
    wc.sendInputEvent({ type: "mouseUp", ...to, button: "left", clickCount: 1 });
  }, { url, points });
const clickOn = async (app: App, url: string, selector: string): Promise<void> => mouse(app, url, [await placeOf(app, url, selector)]);
/** The page as it is drawn, marks included (the app's own screenshot has no native view). */
const pagePicture = async (app: App, url: string, name: string): Promise<void> => {
  const png = await app.evaluate(async ({ webContents }, u) => (await webContents.getAllWebContents().find((w) => w.getURL().startsWith(u))!.capturePage()).toPNG().toString("base64"), url);
  writeFileSync(test.info().outputPath(`${name}.png`), Buffer.from(png, "base64"));
};

async function open(page: Page, url: string): Promise<void> {
  await openColumn(page);
  await page.locator('[data-testid="side-kind-card"][data-kind="browser"]').click();
  await page.getByTestId("browser-address").fill(url);
  await page.getByTestId("browser-address").press("Enter");
  await expect(page.getByTestId("browser-tab")).toHaveAttribute("data-state", "ready", { timeout: UI_MS });
}
async function setup(title: string) {
  const e = await setupP10(tr, ENV);
  await setWindowSize(e.app, WIDE_WINDOW.width, WIDE_WINDOW.height);
  const url = `http://127.0.0.1:${await serve(e.repo)}/`;
  const thread = await threadOf(e.page, e.projectId, title);
  const panel = await openThreadPanel(e.page, thread);
  return { e, page: e.page, app: e.app, url, thread, panel };
}
const chips = (page: Page) => page.getByTestId("composer-pick");
const sentTexts = (launched: Pick<Launched, "dataDir">, threadId: string): string[] =>
  storedEvents(launched.dataDir, threadId).filter((ev) => ev.type === "user-message" || ev.type === "turn-started").map((ev) => JSON.stringify(ev.body));

test("select-send-and-see-it-change", async () => {
  const { e, page, app, url, thread, panel } = await setup("Profile page");
  await open(page, url);
  const select = page.getByTestId("browser-select");
  await select.click();
  await expect(select).toHaveAttribute("aria-pressed", "true");
  await clickOn(app, url, "button");
  await expect(chips(page)).toHaveCount(1, { timeout: UI_MS });
  await expect(chips(page)).toHaveText("Save changesbutton");
  // The page itself never got the click.
  expect(hits).not.toContain("/pressed");
  await expect(panel.getByTestId("composer-input")).toHaveAttribute("placeholder", "What should change?");
  await expect(panel.getByTestId("composer-input")).toBeFocused();
  await pagePicture(app, url, "page-picked");
  await screenshot(page, "page-picks", "picked");

  // A second one, then an area dragged around the fields; each can be taken out again.
  await clickOn(app, url, "input[name=email]");
  await expect(chips(page)).toHaveCount(2, { timeout: UI_MS });
  await expect(chips(page).nth(1)).toContainText("Email");
  const name = await placeOf(app, url, "input[name=name]");
  const email = await placeOf(app, url, "input[name=email]");
  await mouse(app, url, [{ x: 8, y: name.y - 50 }, { x: name.x, y: name.y }, { x: name.x * 2 - 6, y: email.y + 26 }]);
  await expect(chips(page)).toHaveCount(3, { timeout: UI_MS });
  await expect(chips(page).nth(2)).toHaveAttribute("data-kind", "area");
  await pagePicture(app, url, "page-several");
  await screenshot(page, "page-picks", "several");
  await chips(page).nth(2).getByTestId("composer-pick-remove").click();
  await chips(page).nth(1).getByTestId("composer-pick-remove").click();
  await expect(chips(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(select).toHaveAttribute("aria-pressed", "false");

  await panel.getByTestId("composer-input").fill("Make this smaller, aligned right.");
  await panel.getByTestId("composer-send").click();
  await expect(chips(page)).toHaveCount(0, { timeout: UI_MS });
  const card = panel.getByTestId("message-pick");
  await expect(card).toHaveCount(1, { timeout: UI_MS });
  await expect(card).toContainText("Save changes");
  await expect(card).toContainText("Button on Profile");
  await expect(card.locator("img")).toBeVisible({ timeout: UI_MS });
  await expect(panel.getByTestId("message-user")).not.toContainText("Selected on the page");
  await expect.poll(() => sentTexts(e, thread.id).join("\n")).toContain("[Image #1]");
  expect(sentTexts(e, thread.id).join("\n")).toContain("Save changes");
  await page.waitForTimeout(1_000);
  await pagePicture(app, url, "page-working");
  await screenshot(page, "page-picks", "working");

  // Once it ended: how it was, how it is.
  await expect(panel.getByTestId("pick-changes")).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByTestId("pick-changes").locator("img")).toHaveCount(2);
  await pagePicture(app, url, "page-done");
  await screenshot(page, "page-picks", "done");
});

test("what-was-selected-is-gone", async () => {
  const { page, app, url, panel } = await setup("Gone");
  await open(page, url);
  await page.getByTestId("browser-select").click();
  await clickOn(app, url, "button");
  await expect(chips(page)).toHaveCount(1, { timeout: UI_MS });
  renamed = true;
  await expect(chips(page)).toHaveAttribute("data-gone", "true", { timeout: UI_MS });
  await expect(panel.getByTestId("composer-picks-changed")).toContainText("Claude still gets the picture you selected.");
  await screenshot(page, "page-picks", "gone");
  await panel.getByTestId("composer-picks-again").click();
  await expect(chips(page)).toHaveCount(0);
  await expect(page.getByTestId("browser-select")).toHaveAttribute("aria-pressed", "true");
  // Sent with nothing typed.
  await clickOn(app, url, "h1");
  await expect(chips(page)).toHaveText("Profileheading", { timeout: UI_MS });
  await panel.getByTestId("composer-send").click();
  await expect(panel.getByTestId("message-pick")).toContainText("Heading on Profile", { timeout: UI_MS });
});

test("take-over-from-the-agent", async () => {
  const { e, page, app, url, thread, panel } = await setup("Look");
  await panel.getByTestId("composer-input").fill(`look ${url}`);
  await panel.getByTestId("composer-send").click();
  const ring = page.locator('[data-agent="using"]');
  await expect(ring).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("browser-select")).toBeDisabled();
  await screenshot(page, "page-picks", "agent-uses");
  // The pill is a small view of its own over the page.
  await expect
    .poll(() => app.evaluate(async ({ webContents }) => {
      for (const w of webContents.getAllWebContents()) {
        const ok = (await w.executeJavaScript(`(() => { const b = [...document.querySelectorAll("a")].find((x) => x.textContent === "Take over"); if (!b || document.querySelector("main[role=status]") === null) return false; b.click(); return true; })()`).catch(() => false)) as boolean;
        if (ok) return true;
      }
      return false;
    }), { timeout: UI_MS })
    .toBe(true);
  await expect(page.locator('[data-agent="taken"]')).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("browser-select")).toBeEnabled();
  // Its next look is refused, and the page is the agent's again once the turn ended.
  await expect(panel.getByText("I looked at it.")).toBeVisible({ timeout: 30_000 });
  const looks = (): string[] => storedEvents(e.dataDir, thread.id).filter((ev) => ev.type === "tool-result").map((ev) => String(ev.body.output));
  await expect.poll(() => looks().at(-1) ?? "").toContain("The owner took this page over");
  expect(looks()[1]).toContain("Page content");
  await expect(page.locator('[data-agent="none"]')).toBeVisible({ timeout: UI_MS });
});

test("nothing-runs-there", async () => {
  const { e, page, url, panel } = await setup("Not running");
  const port = Number(new URL(url).port);
  await stop();
  await open(page, url);
  await expect(page.getByTestId("browser-not-running")).toContainText(`Nothing runs on 127.0.0.1:${port}`);
  await expect(page.getByTestId("browser-select")).toBeDisabled();
  await screenshot(page, "page-picks", "not-running");
  await page.getByTestId("browser-start").click();
  await expect(panel.getByTestId("message-user")).toContainText(`127.0.0.1:${port}`, { timeout: UI_MS });
  await serve(e.repo, port);
  await expect(page.getByTestId("browser-title")).toHaveText("Profile", { timeout: UI_MS });
  await expect(page.getByTestId("browser-not-running")).toHaveCount(0);
  rmSync(join(e.repo, "size.txt"), { force: true });
});
