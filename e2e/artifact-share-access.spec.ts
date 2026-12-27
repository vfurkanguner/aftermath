// Who a shared artifact's link opens for, chosen in the app's Share panel. The account's server is
// the real auth Worker's routes on an in-memory database (`helpers/fake-teams.ts`); what the link
// then shows to whom is `infra/auth-worker/test/shares.test.ts`.
//
// How this can fail (written before the test):
// - a new link is open to more than its owner;
// - an invitation is shown but not stored, or no email goes out;
// - a typo is sent as an address, or loses what was typed;
// - the organizations are not offered, or a choice is not what the server has afterwards;
// - reopening the panel shows something else than what was chosen;
// - a link made again after it ended shows no access, or the old link's.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { workspace } from "./helpers/board";
import { sendRpc, waitTurnEnd } from "./helpers/phase9";
import { disposeInstances, type Instance, launchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";

const FIXTURES = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/agent/artifacts");
const instances: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
test.afterEach(async () => {
  await disposeInstances(instances);
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

test("artifact-share-people-organization-anyone", async () => {
  test.setTimeout(180_000);
  issuer = await startFakeIssuer({ teams: true });
  const teams = issuer.teams!;
  const { team } = (await (await teams.api(FAKE_ACCOUNTS.owner.sub, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } };
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: { ...accountEnv(issuer), AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES } });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  const { page } = a;
  const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  const thread = await threadOf(page, (await workspace(page)).projects[0]!.project.id, "Artifacts");
  await openThreadPanel(page, thread);
  await waitTurnEnd(a.dataDir, thread.id, await sendRpc(page, thread.id, "publish"), 60_000);

  const panel = page.getByTestId("artifact-share-panel");
  const stored = () => teams.sqlite.prepare("SELECT access, team_id AS team FROM shares").get();
  await page.getByTestId("artifact-share").click({ timeout: UI_MS });
  await shot("1-not-shared");
  await panel.getByTestId("artifact-share-start").click();
  const access = panel.getByTestId("artifact-share-access");
  await expect(access).toHaveAttribute("data-access", "invited", { timeout: UI_MS });
  expect(stored()).toEqual({ access: "invited", team: null });
  await shot("2-new-link");

  const email = panel.getByTestId("artifact-share-email");
  await email.fill("ayse@example.com, bo@example");
  await panel.getByTestId("artifact-share-invite").click();
  await expect(panel.getByRole("alert")).toContainText("bo@example");
  await expect(email).toHaveValue("ayse@example.com, bo@example");
  await shot("3-typo");
  await email.fill("ayse@example.com, bo@example.com");
  await email.press("Enter");
  await expect(panel.getByTestId("artifact-share-person")).toHaveCount(2, { timeout: UI_MS });
  await expect(email).toHaveValue("");
  expect(teams.mail.filter((m) => m.subject.includes("shared")).map((m) => m.to)).toEqual(["ayse@example.com", "bo@example.com"]);
  await panel.getByRole("button", { name: "Remove bo@example.com" }).click();
  await expect(panel.getByTestId("artifact-share-person")).toHaveCount(1, { timeout: UI_MS });

  await access.click();
  await shot("4-choices");
  await expect(page.getByRole("option")).toHaveText(["Only people invited", "Everyone in Acme", "Anyone with the link"]);
  await page.getByRole("option", { name: "Everyone in Acme" }).click();
  await expect(access).toHaveAttribute("data-access", "team", { timeout: UI_MS });
  expect(stored()).toEqual({ access: "team", team: team.teamId });
  await access.click();
  await page.getByRole("option", { name: "Anyone with the link" }).click();
  await expect(access).toHaveAttribute("data-access", "anyone", { timeout: UI_MS });
  await expect(panel.getByTestId("artifact-share-note")).toContainText("No sign-in needed");

  // Closed and opened again: what the server has.
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await page.getByTestId("artifact-share").click();
  await expect(access).toHaveAttribute("data-access", "anyone", { timeout: UI_MS });
  await expect(panel.getByTestId("artifact-share-person")).toHaveText(["ayse@example.com"]);
  await shot("5-anyone");

  // The link ended on the server meanwhile: updating makes a new one, and the panel shows that one's access.
  await page.keyboard.press("Escape");
  teams.sqlite.exec("DELETE FROM share_people; DELETE FROM shares");
  const id = await page.getByTestId("artifact-view").getAttribute("data-artifact-id");
  await waitTurnEnd(a.dataDir, thread.id, await sendRpc(page, thread.id, `again ${id}`), 60_000);
  await page.getByTestId("artifact-share").click();
  await expect(panel.getByRole("alert")).toBeVisible({ timeout: UI_MS });
  await expect(access).toHaveCount(0);
  await panel.getByTestId("artifact-share-start").click();
  await expect(access).toHaveAttribute("data-access", "invited", { timeout: UI_MS });
  await expect(panel.getByTestId("artifact-share-person")).toHaveCount(0);
  await shot("6-made-again");
  await panel.getByTestId("artifact-unshare").click();
  await expect(panel.getByTestId("artifact-share-start")).toBeVisible({ timeout: UI_MS });
  expect(teams.sqlite.prepare("SELECT (SELECT COUNT(*) FROM shares) + (SELECT COUNT(*) FROM share_people) AS n").get()).toEqual({ n: 0 });
});
