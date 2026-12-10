// Remote-access amendment 2026-12-10: Sign in with Apple, email magic links (Cloudflare Email
// Sending) and "Allow sign-up", against fakes only. Apple is the fake OIDC issuer (`FAKE_APPLE`, its
// token endpoint checks the ES256 client secret the app mints from the `.p8` key); Cloudflare is a
// loopback fake (`AFTERMATH_TEST_EMAIL_API`). In E2E the app reaches the issuer directly (no relay,
// `query` mode); the relay itself is unit-tested (`packages/server/src/auth/sign-in-providers.test.ts`).
//
// How this can fail (written before the code):
// - with nothing saved, a request still goes to Apple or Cloudflare, or a new button shows;
// - Apple or an email link makes the first account while "Allow sign-up" is off;
// - an Apple ID that is not the owner's signs in, or makes a second account;
// - "Link Apple" links without the owner being signed in, or Apple at sign-in links by email;
// - a magic link works twice, after it expired, or in a browser that did not start it;
// - a 4th link to one address within 10 minutes is sent;
// - the Apple key or the Cloudflare token lands on disk in the clear, in a log or in the output.
//
// Evidence holds counts, booleans and page titles only: never a key, a token or a link.
import { expect, type Locator, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type FakeEmailApi, startFakeEmailApi } from "./helpers/fake-email";
import { FAKE_ACCOUNTS, FAKE_APPLE, FAKE_CLIENT, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, p14, scanForSecrets, UI_MS } from "./helpers/phase14";
import { openSettings } from "./helpers/phase9";

const { screenshot, evidence, record, writeReport } = p14;

const AUTH_URLS_GLOBAL = "__aftermathAuthUrls";
const PAGE_SIGNED_IN = "You're signed in to Aftermath";
const PAGE_REFUSED = "This Mac belongs to another account";
const PAGE_CHECK_INBOX = "Check your inbox";
const PAGE_LINK_INVALID = "This link was used or has expired";
const PAGE_TOO_MANY = "Too many links to this address";
const PAGE_APPLE_LINKED = "Apple linked";
const SHORT_ATTEMPT_TTL_MS = 3_000;
const SENDER = { accountId: "0123456789abcdef0123456789abcdef", apiToken: "cf_e2e_token_0123456789abcdefghij", from: "signin@e2e.aftermath.test" };

let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let email: FakeEmailApi | undefined;
let browser: CaptureBrowser | undefined;
const track = (inst: Instance): Instance => {
  live.push(inst);
  return inst;
};

test.describe.configure({ mode: "serial" });

test.afterEach(async () => {
  const info = test.info();
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  await email?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
  email = undefined;
});

test.afterAll(() => writeReport());

const startRig = async (extra: Record<string, string> = {}): Promise<Instance> => {
  issuer = await startFakeIssuer();
  email = await startFakeEmailApi();
  browser = await captureBrowser();
  return track(
    await launchInstance("A", {
      env: { AFTERMATH_TEST_OIDC_DISCOVERY: issuer.discoveryUrl, AFTERMATH_TEST_EMAIL_API: email.base, AFTERMATH_TEST_OPEN_EXTERNAL: "capture", ...extra },
    }),
  );
};

const signInSection = async (page: Page): Promise<Locator> => {
  const panel = await openSettings(page, "accounts");
  const section = panel.getByTestId("settings-sign-in");
  await expect(section).toBeVisible({ timeout: UI_MS });
  return section;
};

const capturedUrls = (inst: Instance): Promise<string[]> =>
  inst.app.evaluate((_electron, key) => [...(((globalThis as Record<string, unknown>)[key] as string[] | undefined) ?? [])], AUTH_URLS_GLOBAL);

const nthCapturedUrl = async (inst: Instance, n: number): Promise<string> => {
  await expect.poll(async () => (await capturedUrls(inst)).length, { timeout: UI_MS }).toBeGreaterThanOrEqual(n);
  return (await capturedUrls(inst))[n - 1]!;
};

const saveApple = async (section: Locator): Promise<void> => {
  const form = section.getByTestId("settings-apple");
  await form.getByTestId("apple-services-id").fill(FAKE_APPLE.servicesId);
  await form.getByTestId("apple-team-id").fill(FAKE_APPLE.teamId);
  await form.getByTestId("apple-key-id").fill(FAKE_APPLE.keyId);
  await form.getByTestId("apple-private-key").fill(FAKE_APPLE.privateKey);
  await form.getByTestId("apple-return-url").fill(FAKE_APPLE.returnUrl);
  await form.getByTestId("apple-client-save").click();
  await expect(form.getByTestId("apple-client-status")).toHaveAttribute("data-configured", "true", { timeout: UI_MS });
  await expect(form.getByTestId("apple-private-key")).toHaveValue("");
};

const saveSender = async (section: Locator): Promise<void> => {
  const form = section.getByTestId("settings-email");
  await form.getByTestId("email-account-id").fill(SENDER.accountId);
  await form.getByTestId("email-api-token").fill(SENDER.apiToken);
  await form.getByTestId("email-from").fill(SENDER.from);
  await form.getByTestId("email-sender-save").click();
  await expect(form.getByTestId("email-sender-status")).toHaveAttribute("data-configured", "true", { timeout: UI_MS });
  await expect(form.getByTestId("email-api-token")).toHaveValue("");
};

const setAllowSignUp = async (section: Locator, on: boolean): Promise<void> => {
  const toggle = section.getByTestId("allow-sign-up");
  if ((await toggle.getAttribute("data-checked")) !== (on ? "true" : "false")) await toggle.click();
  await expect(toggle).toHaveAttribute("data-checked", on ? "true" : "false", { timeout: UI_MS });
};

const expectSignedIn = async (section: Locator, who: { name: string; email: string }): Promise<void> => {
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveText(`${who.name} · ${who.email}`);
};

const signOut = async (section: Locator): Promise<void> => {
  await section.getByTestId("sign-out").click();
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false", { timeout: UI_MS });
};

/** Clicks Sign in with Apple and finishes at the fake issuer as `account`; the browser's last page. */
const appleRound = async (inst: Instance, section: Locator, n: number, account: keyof typeof FAKE_ACCOUNTS, button = "sign-in-apple"): Promise<Page> => {
  await section.getByTestId(button).click();
  const url = await nthCapturedUrl(inst, n);
  issuer!.setNextLogin(account);
  return browser!.follow(url);
};

/** Clicks "Email me a link"; the browser page that says "Check your inbox". */
const emailRound = async (inst: Instance, section: Locator, n: number, address?: string): Promise<Page> => {
  if (address !== undefined) await section.getByTestId("sign-in-email").fill(address);
  await section.getByTestId("sign-in-email-link").click();
  return browser!.follow(await nthCapturedUrl(inst, n));
};

const noSecretsLeft = (inst: Instance): string[] => {
  // The PEM's body (its base64 lines) and the token: never on disk in the clear, in a log or the output.
  const keyBody = FAKE_APPLE.privateKey.split("\n").filter((l) => l !== "" && !l.startsWith("-----")).join("");
  const hits = scanForSecrets(inst, [SENDER.apiToken, keyBody.slice(0, 40)]);
  expect(hits).toEqual([]);
  return hits;
};

test("providers-off-no-network", async () => {
  const t = "providers-off-no-network";
  const a = await startRig();
  const section = await signInSection(a.page);
  await screenshot(a.page, t, "settings");
  await expect(section.getByTestId("apple-client-status")).toHaveAttribute("data-configured", "false");
  await expect(section.getByTestId("email-sender-status")).toHaveAttribute("data-configured", "false");
  for (const id of ["sign-in-apple", "sign-in-email-link", "allow-sign-up", "email-test-send"]) await expect(section.getByTestId(id)).toHaveCount(0);
  // The passkey (zero-setup default) is still offered.
  await expect(section.getByTestId("sign-in-passkey")).toBeVisible();
  await a.page.waitForTimeout(UI_MS / 10);
  expect(issuer!.requests()).toEqual([]);
  expect(email!.requests()).toEqual([]);
  evidence(t, { issuerRequests: 0, emailRequests: 0 });
});

test("apple-sign-up-off-then-on", async () => {
  const t = "apple-sign-up-off-then-on";
  const a = await startRig();
  const section = await signInSection(a.page);
  await saveApple(section);
  // No owner and sign-up off: Apple is not offered.
  await expect(section.getByTestId("allow-sign-up")).toHaveAttribute("data-checked", "false");
  // No owner and sign-up off: Apple is shown, disabled, with the reason.
  await expect(section.getByTestId("sign-in-apple")).toBeDisabled();
  await expect(section.getByTestId("sign-up-off")).toBeVisible();
  await screenshot(a.page, t, "sign-up-off");
  await setAllowSignUp(section, true);
  const page = await appleRound(a, section, 1, "owner");
  await expect(page.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedIn(section, FAKE_ACCOUNTS.owner);
  await screenshot(a.page, t, "signed-in");
  // Once there is an owner, the switch has nothing left to allow.
  await expect(section.getByTestId("allow-sign-up")).toBeDisabled();
  expect(issuer!.appleSecrets()).toEqual({ ok: 1, refused: 0 });
  evidence(t, { appleSecretsOk: 1, secretHits: noSecretsLeft(a) });
});

test("apple-owner-only", async () => {
  const t = "apple-owner-only";
  const a = await startRig();
  const section = await signInSection(a.page);
  await saveApple(section);
  await setAllowSignUp(section, true);
  await expect((await appleRound(a, section, 1, "owner")).getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await signOut(section);
  // Another Apple ID: refused.
  const stranger = await appleRound(a, section, 2, "stranger");
  await expect(stranger.getByTestId("auth-result")).toHaveText(PAGE_REFUSED, { timeout: UI_MS });
  await screenshot(stranger, t, "browser-refused");
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  // The owner again: signed in.
  await expect((await appleRound(a, section, 3, "owner")).getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedIn(section, FAKE_ACCOUNTS.owner);
  evidence(t, { strangerRefused: true, ownerSignedIn: true });
});

test("apple-link-from-settings", async () => {
  const t = "apple-link-from-settings";
  const a = await startRig();
  const section = await signInSection(a.page);
  // A Google owner (sign-up off: Apple can never make an account here).
  await section.getByTestId("google-client-id").fill(FAKE_CLIENT.clientId);
  await section.getByTestId("google-client-secret").fill(FAKE_CLIENT.clientSecret);
  await section.getByTestId("google-client-save").click();
  await saveApple(section);
  await section.getByTestId("sign-in-google").click();
  issuer!.setNextLogin("owner");
  await expect((await browser!.follow(await nthCapturedUrl(a, 1))).getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedIn(section, FAKE_ACCOUNTS.owner);
  // Signed in, the owner links Apple (their confirmation).
  const linked = await appleRound(a, section, 2, "owner", "link-apple");
  await expect(linked.getByTestId("auth-result")).toHaveText(PAGE_APPLE_LINKED, { timeout: UI_MS });
  await expect(section.getByTestId("link-apple")).toHaveCount(0, { timeout: UI_MS });
  await screenshot(a.page, t, "linked");
  await signOut(section);
  await expect((await appleRound(a, section, 3, "owner")).getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expectSignedIn(section, FAKE_ACCOUNTS.owner);
  evidence(t, { linked: true, appleSignIn: true });
});

test("magic-link-sign-up-sign-in-used", async () => {
  const t = "magic-link-sign-up-sign-in-used";
  const a = await startRig();
  const section = await signInSection(a.page);
  await saveSender(section);
  await expect(section.getByTestId("sign-in-email-link")).toBeDisabled();
  await setAllowSignUp(section, true);
  const inbox = await emailRound(a, section, 1, "owner@e2e.aftermath.test");
  await expect(inbox.getByTestId("auth-result")).toHaveText(PAGE_CHECK_INBOX, { timeout: UI_MS });
  // The page names the address masked, never in full.
  expect(await inbox.content()).not.toContain("owner@e2e.aftermath.test");
  await expect.poll(() => email!.mails().length, { timeout: UI_MS }).toBe(1);
  expect(email!.mails()[0]).toMatchObject({ to: "owner@e2e.aftermath.test", token: SENDER.apiToken, accountId: SENDER.accountId });
  const first = email!.linkIn(1);
  // The link opens in the browser the attempt began in.
  await inbox.goto(first);
  await expect(inbox.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  await screenshot(a.page, t, "signed-in");
  await signOut(section);
  // Used: nothing.
  await inbox.goto(first);
  await expect(inbox.getByTestId("auth-result")).toHaveText(PAGE_LINK_INVALID, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  // The owner signs in with a fresh link (no address to type now).
  await expect(section.getByTestId("sign-in-email")).toHaveCount(0);
  const again = await emailRound(a, section, 2);
  await expect.poll(() => email!.mails().length, { timeout: UI_MS }).toBe(2);
  await again.goto(email!.linkIn(2));
  await expect(again.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  evidence(t, { mails: 2, usedLinkRefused: true, secretHits: noSecretsLeft(a) });
});

test("magic-link-expired", async () => {
  const t = "magic-link-expired";
  const a = await startRig({ AFTERMATH_TEST_AUTH_ATTEMPT_TTL_MS: String(SHORT_ATTEMPT_TTL_MS) });
  const section = await signInSection(a.page);
  await saveSender(section);
  await setAllowSignUp(section, true);
  const inbox = await emailRound(a, section, 1, "owner@e2e.aftermath.test");
  await expect(inbox.getByTestId("auth-result")).toHaveText(PAGE_CHECK_INBOX, { timeout: UI_MS });
  await expect.poll(() => email!.mails().length, { timeout: UI_MS }).toBe(1);
  await inbox.waitForTimeout(SHORT_ATTEMPT_TTL_MS + 500);
  await inbox.goto(email!.linkIn(1));
  await expect(inbox.getByTestId("auth-result")).toHaveText(PAGE_LINK_INVALID, { timeout: UI_MS });
  await expect(section.getByTestId("sign-in-account")).toHaveAttribute("data-signed-in", "false");
  evidence(t, { expiredRefused: true });
});

test("magic-link-rate-limit-and-test-mail", async () => {
  const t = "magic-link-rate-limit-and-test-mail";
  const a = await startRig();
  const section = await signInSection(a.page);
  await saveSender(section);
  await setAllowSignUp(section, true);
  // A test mail counts like a link.
  const form = section.getByTestId("settings-email");
  await form.getByTestId("email-test-to").fill("owner@e2e.aftermath.test");
  await form.getByTestId("email-test-send").click();
  await expect(form.getByTestId("email-test-result")).toHaveAttribute("data-ok", "true", { timeout: UI_MS });
  for (const n of [1, 2]) {
    await expect((await emailRound(a, section, n, "owner@e2e.aftermath.test")).getByTestId("auth-result")).toHaveText(PAGE_CHECK_INBOX, { timeout: UI_MS });
    // The link is not opened: the attempt waits; Cancel ends it so another can start.
    await section.getByTestId("sign-in-cancel").click();
    await expect(section.getByTestId("sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  }
  const fourth = await emailRound(a, section, 3, "owner@e2e.aftermath.test");
  await expect(fourth.getByTestId("auth-result")).toHaveText(PAGE_TOO_MANY, { timeout: UI_MS });
  await screenshot(fourth, t, "too-many");
  expect(email!.mails()).toHaveLength(3);
  evidence(t, { sent: 3, fourthRefused: true });
});
