import { expect, type Page } from "@playwright/test";
import { FAKE_ACCOUNTS, type FakeIssuer } from "./fake-oidc";

/*
 * Where a desktop sign-in through the auth Worker ends (`infra/auth-worker/src/done.ts`): the
 * Worker's own branded `/done` page, never this Mac's `http://localhost:<port>/auth/done`. The
 * loopback step only redirects there with one word (`?result=`), nothing secret.
 *
 * A sign-in that went through opens `aftermath://signed-in` at once (a 0 s meta refresh). An
 * external scheme never commits a navigation, so in the capture browser the tab must stay on the
 * page: same URL, the `auth-result` title still shown, no error page in its place.
 */

/** The outcomes that open the app at once (the rest only offer the button). */
const OPENS_APP = new Set(["signed-in", "linked", "pair-verified"]);
export const OPEN_APP_URL = "aftermath://signed-in";
/** Long enough for a 0 s meta refresh after `load` to have fired (and, had it replaced the page, to show it). */
const REFRESH_SETTLE_MS = 1500;

export const expectEndsOnWorkerDone = async (page: Page, issuer: FakeIssuer, result: string, title: string, timeout: number): Promise<void> => {
  await expect(page.getByTestId("auth-result")).toHaveText(title, { timeout });
  const landed = page.url();
  const url = new URL(landed);
  expect(url.origin).toBe(issuer.authUrl);
  expect(url.pathname).toBe("/done");
  expect([...url.searchParams.entries()]).toEqual([["result", result]]);
  expect(issuer.doneUrls()).toContain(landed);
  // Nothing of the account or its tokens leaves the Mac in the URL.
  for (const account of Object.values(FAKE_ACCOUNTS)) {
    expect(landed).not.toContain(account.email);
    expect(landed).not.toContain(encodeURIComponent(account.email));
  }
  for (const token of [...issuer.refreshTokens(), ...issuer.lastIdTokens()]) expect(landed.includes(token)).toBe(false);
  expect(landed).not.toMatch(/[?&](code|state|token|id_token|access_token)=/);

  const button = page.getByTestId("open-aftermath");
  await expect(button).toBeVisible();
  await expect(button).toHaveText("Open Aftermath");
  await expect(button).toHaveAttribute("href", OPEN_APP_URL);
  const opensApp = page.locator('meta[http-equiv="refresh"]');
  if (OPENS_APP.has(result)) await expect(opensApp).toHaveAttribute("content", `0;url=${OPEN_APP_URL}`);
  else await expect(opensApp).toHaveCount(0);

  // After the refresh to the app's scheme had its chance: still this page, never an error page.
  await page.waitForLoadState("load");
  await page.waitForTimeout(REFRESH_SETTLE_MS);
  expect(page.url()).toBe(landed);
  await expect(page.getByTestId("auth-result")).toBeVisible();
  await expect(page.getByTestId("auth-result")).toHaveText(title);
};
