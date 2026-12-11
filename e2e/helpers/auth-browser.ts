import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, type CDPSession, chromium, type Page } from "@playwright/test";

/*
 * The capture browser (phase 14): the "system browser" a sign-in URL is handed to. The app runs
 * with `AFTERMATH_TEST_OPEN_EXTERNAL=capture`, so `openAuthUrl` records the URL instead of opening
 * the real browser; the test then follows it here, in headless Chromium. Each `follow` gets a
 * fresh context (its own cookie jar, so the fake issuer's session from an earlier login never
 * carries over). Passkeys are CDP virtual authenticators, never a real one.
 *
 * The browser binary is the repo's own (`CAPTURE_BROWSERS_DIR`, git-ignored), never the owner's
 * Playwright cache: `assertCaptureBrowserInstalled` names the one install command when it is
 * missing, and global setup checks it before a run that needs it.
 *
 * It also records every `Set-Cookie` value the app's server sends under Better Auth's session
 * cookie (`sessionTokens`, for the secret scans), the OAuth `state` of every redirect to the issuer
 * and every account callback URL (`states`, `callbackUrls`, for the forged and replayed callback
 * tests). Those last two are test data only: never written to evidence.
 */

const here = dirname(fileURLToPath(import.meta.url));
/** The capture browser's own Playwright browsers dir (git-ignored). */
export const CAPTURE_BROWSERS_DIR = resolve(here, "../.browsers");
/** Playwright's browser name for the headless shell it launches. */
const HEADLESS_SHELL = "chromium-headless-shell";
export const CAPTURE_BROWSER_INSTALL = `PLAYWRIGHT_BROWSERS_PATH=e2e/.browsers pnpm exec playwright install ${HEADLESS_SHELL}`;

/** Better Auth's session cookie (`<prefix>.session_token`; the prefix is `better-auth`). */
const SESSION_COOKIE = /(?:^|\s|,)(?:__Secure-)?better-auth\.session_token=([^;,\s]*)/g;
/** The attempt cookies `/auth/begin` sets (`aftermath_auth_*`; their value is a per-ceremony secret, for the scans). */
const ATTEMPT_COOKIE = /(?:^|\s|,)aftermath_auth_[a-z]+=([^;,\s]+)/g;
/** The account sign-in redirect (`/api/auth/oauth2/callback/aftermath`). */
const CALLBACK_PATH = "/api/auth/oauth2/callback/aftermath";
const NAVIGATION_MS = 15_000;

/** The headless shell this Playwright launches, inside `CAPTURE_BROWSERS_DIR`. */
export function captureBrowserExecutable(): string {
  const playwrightTest = createRequire(import.meta.url).resolve("@playwright/test");
  // `browsers.json` is not in playwright-core's exports; its package.json is, and sits beside it.
  const browsersJson = join(dirname(createRequire(playwrightTest).resolve("playwright-core/package.json")), "browsers.json");
  const browsers = (JSON.parse(readFileSync(browsersJson, "utf8")) as { browsers: { name: string; revision: string }[] }).browsers;
  const revision = browsers.find((b) => b.name === HEADLESS_SHELL)?.revision;
  if (revision === undefined) throw new Error(`capture browser: Playwright names no ${HEADLESS_SHELL}`);
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return join(CAPTURE_BROWSERS_DIR, `chromium_headless_shell-${revision}`, `chrome-headless-shell-mac-${arch}`, "chrome-headless-shell");
}

/** Throws, naming the install command, unless the capture browser is installed in the repo. */
export function assertCaptureBrowserInstalled(): void {
  const executable = captureBrowserExecutable();
  if (!existsSync(executable)) {
    throw new Error(`capture browser missing (${executable}); install it once with: ${CAPTURE_BROWSER_INSTALL}`);
  }
}

/** A credential a virtual authenticator holds (CDP `WebAuthn.Credential`), to carry into a new context. */
export type VirtualCredential = {
  credentialId: string;
  isResidentCredential: boolean;
  rpId?: string;
  privateKey: string;
  userHandle?: string;
  signCount: number;
};

export type CaptureBrowser = {
  /** Opens `url` in a new context and page, and resolves once its first load is done. */
  follow(url: string): Promise<Page>;
  /**
   * Adds a CDP virtual authenticator (ctap2, internal, resident key, UV) to the latest page; its id.
   * `credentials` are put into it first (a passkey made in an earlier context: each `follow` is a
   * fresh context, and an authenticator lives with its page).
   */
  addVirtualAuthenticator(credentials?: readonly VirtualCredential[], opts?: { userVerified?: boolean }): Promise<string>;
  /** The credentials the newest virtual authenticator holds now. */
  credentials(): Promise<VirtualCredential[]>;
  /** Every session token the app's server set (the token part, before the signature), oldest first. */
  sessionTokens(): string[];
  /** Every non-empty attempt cookie value the app's server set, oldest first (test data only). */
  attemptCookies(): string[];
  /** The `state` of every redirect the app sent to the issuer, oldest first (test data only). */
  states(): string[];
  /** Every account callback URL the browser requested, query included (test data only). */
  callbackUrls(): string[];
  /**
   * Every response the browser got, as `<status> <origin><path>` plus its `error` query value if
   * any: never a query string otherwise (it can carry codes, states and attempt ids). For failures.
   */
  trail(): string[];
  close(): Promise<void>;
};

export async function captureBrowser(): Promise<CaptureBrowser> {
  assertCaptureBrowserInstalled();
  const browser: Browser = await chromium.launch({ headless: true, executablePath: captureBrowserExecutable() });
  const contexts: BrowserContext[] = [];
  const tokens: string[] = [];
  const attemptValues: string[] = [];
  const states: string[] = [];
  const callbacks: string[] = [];
  const responses: string[] = [];
  let latest: Page | undefined;
  let authenticator: { cdp: CDPSession; id: string } | undefined;

  const watch = (context: BrowserContext): void => {
    context.on("request", (request) => {
      try {
        if (new URL(request.url()).pathname === CALLBACK_PATH) callbacks.push(request.url());
      } catch {
        // not a URL we can read
      }
    });
    context.on("response", (response) => {
      try {
        const url = new URL(response.url());
        const error = url.searchParams.get("error");
        responses.push(`${response.status()} ${url.origin}${url.pathname}${error === null ? "" : ` error=${error}`}`);
      } catch {
        // not a URL we can read
      }
      void response
        .headersArray()
        .then((headers) => {
          for (const header of headers) {
            const name = header.name.toLowerCase();
            if (name === "location") {
              try {
                const state = new URL(header.value, response.url()).searchParams.get("state");
                if (state !== null && !states.includes(state)) states.push(state);
              } catch {
                // not a URL
              }
            }
            if (name !== "set-cookie") continue;
            for (const match of header.value.matchAll(ATTEMPT_COOKIE)) {
              const value = match[1] ?? "";
              if (value !== "" && !attemptValues.includes(value)) attemptValues.push(value);
            }
            for (const match of header.value.matchAll(SESSION_COOKIE)) {
              const value = decodeURIComponent(match[1] ?? "");
              const token = value.split(".")[0] ?? "";
              if (token !== "" && !tokens.includes(token)) tokens.push(token);
            }
          }
        })
        .catch(() => undefined);
    });
  };

  return {
    follow: async (url) => {
      const context = await browser.newContext();
      contexts.push(context);
      watch(context);
      const page = await context.newPage();
      latest = page;
      await page.goto(url, { timeout: NAVIGATION_MS });
      return page;
    },
    addVirtualAuthenticator: async (credentials, opts) => {
      if (latest === undefined) throw new Error("capture browser: no page yet");
      const cdp = await latest.context().newCDPSession(latest);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          // A test may make it fail user verification (the spec's authenticators always verify).
          isUserVerified: opts?.userVerified ?? true,
        },
      });
      for (const credential of credentials ?? []) {
        await cdp.send("WebAuthn.addCredential", { authenticatorId, credential: { ...credential } });
      }
      authenticator = { cdp, id: authenticatorId };
      return authenticatorId;
    },
    credentials: async () => {
      if (authenticator === undefined) throw new Error("capture browser: no virtual authenticator yet");
      const { credentials } = await authenticator.cdp.send("WebAuthn.getCredentials", { authenticatorId: authenticator.id });
      return credentials.map((c) => ({ ...c }));
    },
    sessionTokens: () => [...tokens],
    attemptCookies: () => [...attemptValues],
    states: () => [...states],
    callbackUrls: () => [...callbacks],
    trail: () => [...responses],
    close: async () => {
      for (const context of contexts) await context.close().catch(() => undefined);
      await browser.close();
    },
  };
}
