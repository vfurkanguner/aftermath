import { describe, expect, test } from "vite-plus/test";
import { ceremonyPage, PAGE_COPY, PASSKEY_COPY, passkeyPage } from "./ceremony-page.js";

const ROUTES = { script: "/s.js", done: "/done", registerOptions: "/ro", verifyRegistration: "/vr", authenticateOptions: "/ao", verifyAuthentication: "/va" };
const LIMITS = { name: 80, email: 120 };

describe("the sign-in pages of this Mac", () => {
  test("a result shows whether it got there, and escapes who signed in", () => {
    const done = ceremonyPage(PAGE_COPY.signedIn, PAGE_COPY.signedInNote, `<b>"Ada"</b>`);
    expect(done).toContain(`class="icon icon-done"`);
    expect(done).toContain("&lt;b&gt;&quot;Ada&quot;&lt;/b&gt;");
    expect(done).not.toContain("<b>");
    for (const result of [PAGE_COPY.refused, PAGE_COPY.didntFinish, PAGE_COPY.unavailable]) expect(ceremonyPage(result, "")).toContain(`class="icon icon-alert"`);
  });

  test.each(["register", "add", "authenticate"] as const)("%s: only the page's own script, and nothing from another address", (mode) => {
    const html = passkeyPage(mode, ROUTES, LIMITS);
    expect(html.match(/<script/g)).toHaveLength(1);
    expect(html).toContain(`<script type="module" src="/s.js"></script>`);
    expect(html).not.toMatch(/https?:|url\(|\son\w+=/);
    expect(html).toContain(PASSKEY_COPY[mode].button);
    expect(html.includes("<form>")).toBe(mode === "register");
  });
});
