import type { Account } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

/*
 * An account row's name and its second line ("Antigravity · Not signed in · …") truncate in a
 * narrow window: each carries its whole text as a title, so the cut-off part can still be read
 * (main was red: phase-10-audit truncated-no-name on the Antigravity rows).
 */

vi.mock("@/data/connection", () => ({ call: async () => ({ ok: true, value: undefined }) }));
vi.mock("@/dock/panel-openers", () => ({ openAccountTerminal: () => {} }));

let row: typeof import("./account-row");
/** The first import transforms the settings module graph: slow on a cold, loaded run. */
const IMPORT_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  vi.stubGlobal("window", {});
  row = await import("./account-row");
}, IMPORT_TIMEOUT_MS);
afterAll(() => {
  vi.unstubAllGlobals();
});

const account = (over: Partial<Account>): Account =>
  ({
    id: "antigravity-default",
    kind: "antigravity",
    name: "Antigravity",
    configDir: null,
    managed: false,
    shareSetup: false,
    status: "needs-login",
    statusAt: null,
    credentialWarning: false,
    links: [],
    mcpShare: null,
    identity: null,
    isDefault: true,
    createdAt: "2026-12-14T00:00:00.000Z",
    ...over,
  }) as Account;

const titleOf = (html: string, testId: string): string | undefined => {
  const tag = new RegExp(`<span[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0] ?? "";
  return /title="([^"]*)"/.exec(tag)?.[1];
};

test("a row's name and its details line carry their whole text as a title", () => {
  const html = renderToStaticMarkup(<row.AccountRow account={account({})} onSignIn={() => {}} />);
  expect(titleOf(html, "account-name-antigravity-default")).toBe("Antigravity");
  expect(titleOf(html, "account-details-antigravity-default")).toMatch(/^Antigravity · .+/);
});

test("the details title names who is signed in, as the line does", () => {
  const html = renderToStaticMarkup(
    <row.AccountRow
      account={account({
        status: "ok",
        name: "Antigravity (default)",
        identity: { name: null, email: "dev@example.com", orgName: "Acme", plan: null, authMethod: null },
      })}
      onSignIn={() => {}}
    />,
  );
  expect(titleOf(html, "account-name-antigravity-default")).toBe("Antigravity");
  expect(titleOf(html, "account-details-antigravity-default")).toContain("dev@example.com · Acme");
});
