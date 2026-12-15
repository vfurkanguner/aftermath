// Sign-in pages in Aftermath's look: every page the auth Worker serves (infra/auth-worker), reached
// through its real routes (`infra/auth-worker/test/screens.ts`), and both emails it sends, rendered
// in the capture browser (headless Chromium) in light and dark, each screenshotted as
// `<NN-screen>--<light|dark>.png` (one viewport tall, which fits every one) for the owner's review. Pages are served with the Worker's own
// headers, so its CSP applies: a style or mark it blocked would show in the PNGs and fail here.
//
// How this can fail (written before the test):
// - the CSP blocks the inline styles (the page falls back to unstyled HTML);
// - a page loses its title or its next step, or a light/dark scheme leaves text unreadable
//   (text colour equal to the background);
// - the Apple or Google mark does not render (an SVG with no size).
import { type Browser, chromium, expect, test } from "@playwright/test";
import { EMAILS, SCREENS } from "../infra/auth-worker/test/screens";
import { captureBrowserExecutable } from "./helpers/auth-browser";
import { createReporter } from "./helpers/report";

const ORIGIN = "https://auth.example.test";
const { screenshot, record, writeReport } = createReporter("auth-worker-pages");
const TEST = "auth-worker-pages-look-like-aftermath-in-light-and-dark";

let browser: Browser | null = null;
test.afterEach(async ({}, info) => {
  record(info.title, info.status ?? "unknown", info.duration);
  await browser?.close().catch(() => undefined);
  browser = null;
});
test.afterAll(() => writeReport());

test(TEST, async () => {
  test.setTimeout(120_000);
  const pages: { name: string; status: number; headers: Record<string, string>; body: string; title?: string; next?: string }[] = [];
  for (const screen of SCREENS) {
    const response = await screen.response();
    pages.push({ name: screen.name, status: response.status, headers: Object.fromEntries(response.headers), body: await response.text(), title: screen.title, ...(screen.next === undefined ? {} : { next: screen.next }) });
  }
  for (const email of EMAILS) pages.push({ name: email.name, status: 200, headers: { "content-type": "text/html; charset=utf-8" }, body: await email.html() });

  browser = await chromium.launch({ headless: true, executablePath: captureBrowserExecutable() });
  for (const scheme of ["light", "dark"] as const) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 1180 }, deviceScaleFactor: 2, colorScheme: scheme });
    // Nothing leaves the test: the pages are served from memory, anything else (the email's icon) is refused.
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const found = url.origin === ORIGIN ? pages.find((p) => url.pathname === `/${p.name}`) : undefined;
      if (found === undefined) return route.abort();
      return route.fulfill({ status: found.status, headers: found.headers, body: found.body });
    });
    // Every CSP violation the page reports (a blocked style, image or form target), not only the console's.
    await context.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __cspViolations: string[] }).__cspViolations = seen;
      document.addEventListener("securitypolicyviolation", (e) => seen.push(`${e.violatedDirective} ${e.blockedURI}`));
    });
    const page = await context.newPage();
    const blocked: string[] = [];
    page.on("console", (m) => {
      if (/Content Security Policy/i.test(m.text())) blocked.push(m.text());
    });
    for (const p of pages) {
      await page.goto(`${ORIGIN}/${p.name}`);
      if (p.title !== undefined) {
        await expect(page.getByRole("heading", { level: 1, name: p.title })).toBeVisible();
        // Styled: the page's own font stack and its theme's background, not the browser's defaults.
        const look = await page.evaluate(() => ({ font: getComputedStyle(document.body).fontFamily, bg: getComputedStyle(document.body).backgroundColor, fg: getComputedStyle(document.body).color }));
        expect(look.font).toContain("Inter");
        expect(look.bg).toBe(scheme === "dark" ? "rgb(0, 0, 0)" : "rgb(255, 255, 255)");
        expect(look.fg).not.toBe(look.bg);
        if (p.next !== undefined) await expect(page.locator("p.next")).toContainText(p.next);
      }
      if (p.name === "01-sign-in") {
        for (const name of ["Continue with Apple", "Continue with Google"]) {
          const mark = page.getByRole("link", { name }).locator("svg");
          expect((await mark.boundingBox())?.width).toBe(18);
        }
      }
      if (p.name === "14-email-sign-in") {
        await expect(page.getByRole("heading", { level: 1, name: "Sign in to Aftermath" })).toBeVisible();
        await expect(page.getByRole("link", { name: "Sign in to Aftermath" })).toBeVisible();
      }
      if (p.name === "15-email-invite") {
        await expect(page.getByRole("heading", { level: 1, name: "Join Lab on Aftermath" })).toBeVisible();
        for (const text of ["If you accept, you can:", "You cannot:", "See projects you were not given"]) await expect(page.getByText(text, { exact: true })).toBeVisible();
      }
      expect(await page.evaluate(() => (window as unknown as { __cspViolations: string[] }).__cspViolations)).toEqual([]);
      await screenshot(page, TEST, `${p.name}--${scheme}`);
    }
    expect(blocked).toEqual([]);
    await context.close();
  }
});
