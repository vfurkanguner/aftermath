import { type Browser, type BrowserContext, chromium, type Page } from "@playwright/test";

/*
 * The capture browser (phase 14): the "system browser" a sign-in URL is handed to. The app runs
 * with `AFTERMATH_TEST_OPEN_EXTERNAL=capture`, so `openAuthUrl` records the URL instead of opening
 * the real browser; the test then follows it here, in headless Chromium. Each `follow` gets a
 * fresh context (its own cookie jar, so the fake issuer's session from an earlier login never
 * carries over). Passkeys are CDP virtual authenticators, never a real one.
 *
 * It also records every `Set-Cookie` value the app's server sends under Better Auth's session
 * cookie, so a test can scan for the session token afterwards (`sessionTokens`).
 */

/** Better Auth's session cookie (`<prefix>.session_token`; the prefix is `better-auth`). */
const SESSION_COOKIE = /(?:^|\s|,)(?:__Secure-)?better-auth\.session_token=([^;,\s]*)/g;
const NAVIGATION_MS = 15_000;

export type CaptureBrowser = {
  /** Opens `url` in a new context and page, and resolves once its first load is done. */
  follow(url: string): Promise<Page>;
  /** Adds a CDP virtual authenticator (ctap2, internal, resident key, UV) to the latest page; its id. */
  addVirtualAuthenticator(): Promise<string>;
  /** Every session token the app's server set (the token part, before the signature), oldest first. */
  sessionTokens(): string[];
  /**
   * Every response the browser got, as `<status> <origin><path>` plus its `error` query value if
   * any: never a query string otherwise (it can carry codes, states and attempt ids). For failures.
   */
  trail(): string[];
  close(): Promise<void>;
};

export async function captureBrowser(): Promise<CaptureBrowser> {
  const browser: Browser = await chromium.launch({ headless: true });
  const contexts: BrowserContext[] = [];
  const tokens: string[] = [];
  const responses: string[] = [];
  let latest: Page | undefined;

  const watch = (context: BrowserContext): void => {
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
            if (header.name.toLowerCase() !== "set-cookie") continue;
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
    addVirtualAuthenticator: async () => {
      if (latest === undefined) throw new Error("capture browser: no page yet");
      const cdp = await latest.context().newCDPSession(latest);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          transport: "internal",
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
        },
      });
      return authenticatorId;
    },
    sessionTokens: () => [...tokens],
    trail: () => [...responses],
    close: async () => {
      for (const context of contexts) await context.close().catch(() => undefined);
      await browser.close();
    },
  };
}
