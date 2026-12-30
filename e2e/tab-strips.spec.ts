// The two tab strips (owner 2026-12-27, canvas "Pinned tabs"), on the real built app.
//  - pinned-tab-one-mark: a pinned chat is a square with its agent's logo alone; a hairline parts it from
//    the others; while its agent works a dot sits on the logo; its name shows on hover.
//  - side-strip-scrolls-without-a-bar: with more side tabs than room no scrollbar lies over them, every
//    tab in sight takes its clicks, the wheel scrolls sideways, and the "+" stays in sight.
//
// How this can fail (written before the code was run): the chat bubble comes back beside the logo; the
// dot changes the tab's width; the bar takes the strip's height; the "+" scrolls away with the tabs.
import { dirname } from "node:path";
import { expect, type Page, test } from "@playwright/test";
import { openColumn } from "./helpers/phase11";
import { disposeP13, newP13Tracker, UI_MS } from "./helpers/phase13";
import { addProject, launchChat, makeGitRepo, send } from "./helpers/project";
import { createReporter } from "./helpers/report";

const { screenshot, record, writeReport } = createReporter("tab-strips");
const tr = newP13Tracker();

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeP13(tr);
});
test.afterAll(() => writeReport());

const open = async (): Promise<Page> => {
  const launched = await launchChat();
  tr.apps.push(launched);
  const repo = makeGitRepo();
  tr.dirs.push(dirname(repo));
  await addProject(launched, repo);
  await expect(launched.page.getByTestId("draft-thread")).toBeVisible({ timeout: UI_MS });
  return launched.page;
};

async function askMode(page: Page): Promise<void> {
  await page.getByTestId("permission-toggle").click();
  await expect(page.getByTestId("permission-toggle")).toHaveText("Ask");
}

test("pinned-tab-one-mark", async () => {
  test.setTimeout(90_000);
  const page = await open();
  await send(page, "work-steps");
  const tab = page.locator('[data-testid="dock-tab"][data-thread-id]').first();
  await expect(tab.getByTestId("dock-tab-status")).toHaveAttribute("data-status", "running", { timeout: UI_MS });
  await tab.click({ button: "right" });
  await page.getByTestId("tab-menu-pin").click();
  await expect(tab).toHaveAttribute("data-pinned", "true");

  // Working: the logo stays, with a dot on its corner.
  const mark = tab.getByTestId("dock-tab-pinned-icon");
  await expect(mark.locator("svg")).toHaveCount(1);
  await expect(mark.locator("svg[data-brand-logo]")).toBeVisible();
  await expect(tab.getByTestId("dock-tab-status")).toHaveAttribute("data-status", "running");
  const host = page.locator(".dv-tab").filter({ has: tab });
  await expect(host).toHaveAttribute("aria-label", /, Running$/);
  const size = async () => {
    const b = (await tab.boundingBox())!;
    return [b.width, b.height];
  };
  expect(await size()).toEqual([30, 30]);

  // A second, unpinned tab: the hairline lies between the two.
  await page.keyboard.press("Meta+t");
  const next = page.locator('[data-testid="dock-tab"][data-pinned="false"]').first();
  await expect(next).toBeVisible({ timeout: UI_MS });
  const [a, b] = [(await tab.boundingBox())!, (await next.boundingBox())!];
  expect(b.x - (a.x + a.width)).toBe(12);
  await screenshot(page, "pinned-tab-one-mark", "working");

  await tab.hover();
  await expect(page.getByRole("tooltip")).toHaveText(/, Running$/, { timeout: UI_MS });
  await screenshot(page, "pinned-tab-one-mark", "hover");

  // Stopped: the logo alone, in the same square.
  await tab.click();
  await expect(tab).toHaveAttribute("data-shown", "true");
  await page.getByTestId("composer-stop").click();
  await expect(tab.getByTestId("dock-tab-status")).toHaveCount(0, { timeout: UI_MS });
  await expect(host).toHaveAttribute("aria-label", "work-steps");
  await expect(mark.locator("svg")).toHaveCount(1);
  expect(await size()).toEqual([30, 30]);
  await screenshot(page, "pinned-tab-one-mark", "open");

  // Waiting for the owner: the amber dot, and the name says so.
  await askMode(page);
  await send(page, "edit-inside");
  await expect(page.getByTestId("approval-card")).toBeVisible({ timeout: UI_MS });
  await expect(tab.getByTestId("dock-tab-status")).toHaveAttribute("data-status", "awaiting-approval");
  await expect(host).toHaveAttribute("aria-label", "work-steps, Needs you");
  await screenshot(page, "pinned-tab-one-mark", "needs-you");
});

test("side-strip-scrolls-without-a-bar", async () => {
  const page = await open();
  await openColumn(page);
  const plus = page.getByTestId("side-new-tab");
  for (let i = 0; i < 8; i += 1) {
    if (i > 0) await plus.click();
    await page.locator('[data-testid="side-kind-card"][data-kind="terminal"]').click();
    await expect(page.getByTestId("side-tab")).toHaveCount(i + 1);
  }
  const strip = page.getByTestId("side-tab-scroller");
  const look = () =>
    strip.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const tabs: HTMLElement[] = Array.from(el.querySelectorAll('[data-testid="side-tab"]'));
      const inSight = tabs.map((t) => t.getBoundingClientRect()).filter((r) => r.left >= box.left && r.right <= box.right);
      return {
        overflows: el.scrollWidth > el.clientWidth,
        bar: el.offsetHeight - el.clientHeight,
        barWidth: getComputedStyle(el).scrollbarWidth,
        left: el.scrollLeft,
        max: el.scrollWidth - el.clientWidth,
        inSight: inSight.length,
        // The lowest row of pixels of each tab in sight, where the bar lay.
        taken: inSight.filter((r) => document.elementFromPoint(r.left + 20, r.bottom - 3)?.closest('[data-testid="side-tab"]') === null).length,
      };
    });
  const end = await look();
  expect(end).toMatchObject({ overflows: true, bar: 0, barWidth: "none", taken: 0 });
  expect(end.inSight).toBeGreaterThan(0);
  expect(end.left, "the new tab at the end is in sight").toBeGreaterThan(end.max - 2);
  await expect(plus).toBeInViewport({ ratio: 1 });
  await strip.hover();
  await screenshot(page, "side-strip-scrolls-without-a-bar", "end");

  // A mouse wheel that only turns up and down.
  await page.mouse.wheel(0, -5_000);
  await expect.poll(async () => (await look()).left).toBe(0);
  await expect(plus).toBeInViewport({ ratio: 1 });
  const first = page.getByTestId("side-tab").first();
  const box = (await first.boundingBox())!;
  await page.mouse.click(box.x + 20, box.y + box.height - 3);
  await expect(first).toHaveAttribute("aria-selected", "true");
  await screenshot(page, "side-strip-scrolls-without-a-bar", "start");
});
