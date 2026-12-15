import { describe, expect, it } from "vite-plus/test";
import { inviteEmail } from "../src/cloud/teams.js";
import { signInEmail } from "../src/email.js";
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
  expect(html).toContain(`<h1>${title}</h1>`);
  expect(html).toContain(`<title>${title} · Aftermath</title>`);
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
