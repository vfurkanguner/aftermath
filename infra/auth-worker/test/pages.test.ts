import { describe, expect, it } from "vite-plus/test";
import { inviteEmail } from "../src/cloud/teams.js";
import { OPEN_APP_URL } from "../src/done.js";
import { signInEmail } from "../src/email.js";
import { escapeHtml } from "../src/http.js";
import { setup } from "./harness.js";
import { authorize, EMAILS, SCREENS, sealedOf } from "./screens.js";

/*
 * Every page the Worker serves, reached through its real routes, renders in Aftermath's look with
 * its title and its next step, under the strict CSP and with nothing loaded from elsewhere.
 */

const pageOf = async (response: Response, status: number, title: string): Promise<string> => {
  expect(response.status).toBe(status);
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  const html = await response.text();
  expect(html).toMatch(new RegExp(`<h1( data-testid="[a-z-]+")?>${escapeHtml(title)}</h1>`));
  expect(html).toContain(`<title>${escapeHtml(title)} · Aftermath</title>`);
  expect(html).toContain("prefers-color-scheme:dark");
  expect(html).not.toMatch(/<script|<link|@import|url\(http/);
  return html;
};

describe("pages", () => {
  for (const screen of SCREENS) {
    it(`${screen.name}: its title${screen.next === undefined ? "" : " and its next step"}`, async () => {
      const html = await pageOf(await screen.response(), screen.status, screen.title);
      if (screen.next !== undefined) {
        expect(html).toContain('<p class="next">');
        expect(html).toContain(screen.next);
      }
    });
  }

  it("the chooser shows Apple and Google with their own marks, then the email link", async () => {
    const html = await (await authorize(await setup())).text();
    expect(html).toContain('fill="#4285F4"'); // Google's G in its own colours
    expect(html).toContain("M16.365 1.43"); // Apple's logo
    expect(html.indexOf("Continue with Apple")).toBeLessThan(html.indexOf("Continue with Google"));
    expect(html.indexOf("Continue with Google")).toBeLessThan(html.indexOf("Email me a link"));
  });

  it("no way to sign in says so", async () => {
    const html = await (await SCREENS.find((s) => s.name === "13-no-way-to-sign-in")!.response()).text();
    expect(html).toContain("No way to sign in is set up on this server yet.");
    expect(html).not.toContain("Continue with");
  });

  it("the email form shows a bad address as an error, escaped", async () => {
    const w = await setup();
    const bad = await pageOf(await w.form("/email/start", { request: await sealedOf(w), email: '"><script>x</script>' }), 400, "Email me a link");
    expect(bad).toContain('class="error"');
    expect(bad).toContain("That does not look like an email address.");
    expect(bad).not.toContain("<script>x");
  });

  it("check your inbox names the address and offers a different one", async () => {
    const html = await (await SCREENS.find((s) => s.name === "03-check-inbox")!.response()).text();
    expect(html).toContain("<strong>ada@example.com</strong>");
    expect(html).toMatch(/<a href="\/email\?request=[^"]+">use a different email<\/a>/);
  });

  it("email not sent offers to send the same address again", async () => {
    const html = await (await SCREENS.find((s) => s.name === "10-email-not-sent")!.response()).text();
    expect(html).toContain('<input type="hidden" name="email" value="ada@example.com">');
    expect(html).toContain(">Try again</button>");
  });
});

describe("the end of a desktop sign-in (/done)", () => {
  const done = async (query: string): Promise<string> => (await (await setup()).call(`/done${query}`)).text();

  it("says signed in, offers to open the app by its scheme, and carries the app's auth-result", async () => {
    const html = await done("?result=signed-in");
    expect(html).toContain('<h1 data-testid="auth-result">You&#39;re signed in to Aftermath</h1>');
    expect(html).toContain("You can close this tab and go back to Aftermath.");
    expect(html).toContain(`href="${OPEN_APP_URL}"`);
    expect(html).toContain(">Open Aftermath</a>");
    expect(html).not.toContain('<p class="next">');
    // Opens the app at once, without a script (the CSP allows none).
    expect(html).toContain(`<meta http-equiv="refresh" content="0;url=${OPEN_APP_URL}">`);
    expect(OPEN_APP_URL).toBe("aftermath://signed-in");
  });

  it("linked and pair-verified open the app too; refused, cancelled and failed only offer the button", async () => {
    for (const result of ["linked", "pair-verified"]) expect(await done(`?result=${result}`)).toContain('http-equiv="refresh"');
    for (const result of ["refused", "cancelled", "failed", "bogus"]) {
      const html = await done(`?result=${result}`);
      expect(html).not.toContain('http-equiv="refresh"');
      expect(html).toContain(`href="${OPEN_APP_URL}"`);
    }
  });

  it("a cancelled or failed local step says it didn't finish, with the next step", async () => {
    for (const result of ["cancelled", "failed"]) {
      const html = await done(`?result=${result}`);
      expect(html).toContain("This sign-in didn&#39;t finish");
      expect(html).toContain('<p class="next">');
      expect(html).toContain("choose Sign in to start again");
    }
    expect(await done("?result=cancelled")).toContain("was cancelled");
  });

  it("an unknown, missing or hostile result reads as didn't finish and echoes nothing", async () => {
    for (const query of ["", "?result=", "?result=owner%40example.com", '?result="><script>x</script>', "?result=signed-in%20"]) {
      const html = await done(query);
      expect(html).toContain("This sign-in didn&#39;t finish");
      expect(html).not.toMatch(/example\.com|<script>x|signed-in /);
    }
  });

  it("is a page of its own: no cookie, never cached, no referrer", async () => {
    const response = await (await setup()).call("/done?result=signed-in");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  });
});

describe("emails", () => {
  it("the sign-in link email: branded HTML and the same words as text", async () => {
    const w = await setup();
    await w.form("/email/start", { request: await sealedOf(w), email: "ada@example.com" });
    const mail = w.mail.at(-1)!;
    const link = /(https:\S+\/email\/verify\?token=\S+)/.exec(mail.text)![1]!;
    for (const part of [mail.text, mail.html]) {
      expect(part).toContain("Sign in to Aftermath");
      expect(part).toContain(link);
      expect(part).toContain("It works once, for 10 minutes");
    }
    expect(mail.html).toContain("prefers-color-scheme:dark");
    expect(mail.html).toContain('alt="Aftermath"');
    expect(mail).toMatchObject(signInEmail(link, "ada@example.com"));
    expect(await EMAILS[0]!.html()).toContain("Sign in to Aftermath");
  });

  it("the invite email keeps the consent lists in both parts, escaped", () => {
    const { text, html } = inviteEmail("ada@example.com", "Lab <b>", "bob@example.com", ["Run commands in: Web app", "See the board"], ["See projects you were not given"]);
    for (const part of [text, html]) {
      expect(part).toContain("If you accept, you can:");
      expect(part).toContain("You cannot:");
      expect(part).toContain("Run commands in: Web app");
      expect(part).toContain("See projects you were not given");
      expect(part).toContain("sign in with bob@example.com");
    }
    expect(html).toContain("Lab &lt;b&gt;");
    expect(html).not.toContain("<b>");
  });
});
