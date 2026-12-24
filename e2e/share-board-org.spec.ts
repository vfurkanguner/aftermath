// Share board works for real (Goal 5): "Share board…" lists the signed-in account's organizations
// from the auth Worker and shares the board to one with `POST /cloud/boards`. The fake issuer runs
// the real Worker's teams and boards routes (`helpers/fake-teams.ts`) on an in-memory database; no
// test reaches the live Worker.
//
// How this can fail (written before the test):
// - the dialog still lists Personal only, or still says shared boards aren't available;
// - Share board sends nothing, sends the raw clone URL, or the board header stays local;
// - the options (open to the organization, agent pickup, merge approvers) are not saved, so the
//   dialog reopens on the defaults;
// - "Everyone in Acme can join" off is only saved, not enforced: a member who was not invited is
//   still offered the board;
// - a second account in the organization is not offered the board from the repo, or cannot join;
// - signed out, the dialog lets you press Share instead of asking you to sign in.
import { execFileSync } from "node:child_process";
import { expect, type Page, test } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { openBoardViaKey, readyBoard, workspace } from "./helpers/board";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, relaunchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";
import { rpcValue } from "./helpers/phase9";
import { target } from "./helpers/target";

test.skip(target() === "packaged", "the packaged app ignores test switches (loopback bind, capture browser)");

const ORIGIN = "git@github.com:Acme/App.git";
const REMOTE = "github.com/acme/app";

type Sharing = {
  mode: "local" | "shared";
  board: { boardId: string; orgId: string; orgName: string; remote: string } | null;
  offer: { boardId: string; orgName: string } | null;
  options?: { openToOrg: boolean; agentPickup: string; mergeApprovers: string };
};

let instances: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;
test.afterEach(async () => {
  await disposeInstances(instances);
  instances = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

/** The project's board, open: restored by the layout after a relaunch, else opened with ⌘B. */
const ensureBoard = async (inst: Instance, projectId: string): Promise<void> => {
  const restored = await readyBoard(inst.page, projectId)
    .waitFor({ timeout: UI_MS })
    .then(() => true)
    .catch(() => false);
  if (!restored) await openBoardViaKey(inst.page, projectId);
};
const projectIdOf = async (inst: Instance): Promise<string> => (await workspace(inst.page)).projects[0]!.project.id;
const openShare = async (page: Page) => {
  // The toolbar's Share (the board's `…` menu is gone, 2026-12-19).
  await page.getByTestId("board-share").click();
  const dialog = page.getByTestId("share-board-dialog");
  await expect(dialog).toBeVisible({ timeout: UI_MS });
  return dialog;
};

test("share-board-org-share-reopen-join", async () => {
  test.setTimeout(300_000);
  issuer = await startFakeIssuer({ teams: true });
  const teams = issuer.teams!;
  const owner = FAKE_ACCOUNTS.owner;
  const ayse = FAKE_ACCOUNTS.ayse;
  // Acme: the owner's organization, Ayşe a member of it (invited and accepted at the Worker).
  const acme = ((await (await teams.api(owner.sub, "/cloud/teams", "POST", { name: "Acme" })).json()) as { team: { teamId: string } }).team;
  expect((await teams.api(owner.sub, `/cloud/teams/${acme.teamId}/invites`, "POST", { email: ayse.email, role: "member" })).status).toBeLessThan(300);
  const invite = ((await (await teams.api(ayse.sub, "/cloud/teams")).json()) as { invites: { inviteId: string }[] }).invites[0]!;
  expect((await teams.api(ayse.sub, `/cloud/invites/${invite.inviteId}/accept`, "POST")).status).toBe(200);

  browser = await captureBrowser();
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  execFileSync("git", ["remote", "add", "origin", ORIGIN], { cwd: a.repo });
  const projectId = await projectIdOf(a);
  await openBoardViaKey(a.page, projectId);
  await expect(a.page.getByTestId("board-presence")).toHaveAttribute("data-scope", "local", { timeout: UI_MS });

  // The dialog lists the account's real organization, picked first; Personal stays.
  let dialog = await openShare(a.page);
  await expect(dialog.getByTestId(`share-where-org-${acme.teamId}`)).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId(`share-where-org-${acme.teamId}`)).toContainText("Acme");
  await expect(dialog.getByTestId(`share-where-org-${acme.teamId}`)).toContainText("2 members");
  await expect(dialog.getByTestId("share-where-personal")).toBeVisible();
  await expect(dialog).not.toContainText("aren't available");
  await dialog.getByTestId("share-next").click();
  await expect(dialog.locator('[data-step="who"]')).toHaveCount(1, { timeout: UI_MS });
  await dialog.getByTestId("share-open-to-org").click();
  await dialog.getByTestId("share-agent-pickup-any").click();
  await dialog.getByTestId("share-merge-approvers-anyone").click();
  await dialog.getByTestId("share-invite-input").fill("kai@acme.test");
  await dialog.getByTestId("share-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });

  // Made at the Worker for the normalized remote; the header shows the board shared, its people.
  const rows = teams.sqlite.prepare("SELECT team_id, remote_key, created_by FROM shared_boards").all() as { team_id: string; remote_key: string; created_by: string }[];
  expect(rows).toEqual([{ team_id: acme.teamId, remote_key: REMOTE, created_by: owner.sub }]);
  const sent = teams.sqlite.prepare("SELECT email FROM team_invites WHERE team_id = ? AND email = ?").all(acme.teamId, "kai@acme.test");
  expect(sent).toHaveLength(1);
  const presence = a.page.getByTestId("board-presence");
  await expect(presence).toHaveAttribute("data-scope", "shared", { timeout: UI_MS });
  await expect(a.page.getByTestId("board-members")).toHaveAttribute("aria-label", "2 people on this board");
  const shared = await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId });
  expect(shared.mode).toBe("shared");
  expect(shared.board?.orgId).toBe(acme.teamId);
  expect(shared.options).toEqual({ openToOrg: false, agentPickup: "any", mergeApprovers: "anyone" });
  // Closed to the organization, at the Worker: Ayşe is a member of Acme but was not invited here, so
  // she is not offered it; the sharer still is.
  const offered = async (sub: string) =>
    ((await (await teams.api(sub, `/cloud/boards?remote=${encodeURIComponent(REMOTE)}`)).json()) as { boards: { boardId: string }[] }).boards.map((x) => x.boardId);
  expect(await offered(ayse.sub)).toEqual([]);
  expect(await offered(owner.sub)).toEqual([shared.board!.boardId]);

  // Ayşe, on her own Mac with a clone of the repo, is not offered it either: no banner, no offer.
  let b = await launchInstance("B", { env: accountEnv(issuer) });
  instances.push(b);
  await signInAccount({ issuer, browser }, b, "ayse");
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app.git"], { cwd: b.repo });
  const bProject = await projectIdOf(b);
  await openBoardViaKey(b.page, bProject);
  const closed = await rpcValue<Sharing>(b.page, "GetBoardSharing", { projectId: bProject });
  expect(closed.mode).toBe("local");
  expect(closed.offer).toBeNull();
  await expect(b.page.getByTestId("board-presence")).toHaveAttribute("data-scope", "local", { timeout: UI_MS });
  await expect(b.page.getByTestId("board-join-banner")).toHaveCount(0);

  // Reopening shows the saved state: Acme, its note, and the options chosen.
  dialog = await openShare(a.page);
  await expect(dialog.getByTestId(`share-where-org-${acme.teamId}`)).toHaveAttribute("aria-checked", "true");
  await expect(dialog.getByTestId("share-shared-note")).toContainText("Shared with Acme");
  await dialog.getByTestId("share-next").click();
  await expect(dialog.getByTestId("share-open-to-org")).toHaveAttribute("aria-checked", "false");
  await expect(dialog.getByTestId("share-agent-pickup")).toHaveAttribute("data-value", "any");
  await expect(dialog.getByTestId("share-merge-approvers")).toHaveAttribute("data-value", "anyone");
  await expect(dialog.getByTestId("share-submit")).toHaveText("Save");
  // Opened to everyone in Acme and saved: the same board, now offered to every member.
  await dialog.getByTestId("share-open-to-org").click();
  await dialog.getByTestId("share-submit").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  expect(teams.sqlite.prepare("SELECT COUNT(*) AS n FROM shared_boards").get()).toEqual({ n: 1 });
  expect(await offered(ayse.sub)).toEqual([shared.board!.boardId]);
  expect((await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId })).options?.openToOrg).toBe(true);

  // Now open to Acme, Ayşe's Mac is offered the same board when it shows the board again, and she joins it.
  b = await relaunchInstance(b);
  instances = [a, b];
  await ensureBoard(b, bProject);
  const banner = b.page.getByTestId("board-join-banner");
  await expect(banner).toBeVisible({ timeout: UI_MS });
  await expect(banner).toHaveAttribute("data-board-id", shared.board!.boardId);
  await expect(banner.getByTestId("board-join-title")).toHaveText("Acme shares a project for this repo");
  await banner.getByTestId("board-join-join").click();
  await expect(banner).toHaveCount(0, { timeout: UI_MS });
  await expect(b.page.getByTestId("board-presence")).toHaveAttribute("data-scope", "shared", { timeout: UI_MS });
  expect((await rpcValue<Sharing>(b.page, "GetBoardSharing", { projectId: bProject })).board?.boardId).toBe(shared.board!.boardId);
});

test("share-board-signed-out-asks-to-sign-in", async () => {
  test.setTimeout(120_000);
  issuer = await startFakeIssuer({ teams: true });
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  const projectId = await projectIdOf(a);
  await openBoardViaKey(a.page, projectId);
  const dialog = await openShare(a.page);
  await expect(dialog.getByTestId("share-sign-in-note")).toHaveText("Sign in to Aftermath to share this project with your organizations.");
  await expect(dialog.getByTestId("share-submit")).toHaveCount(0);
  await expect(dialog).not.toContainText("aren't available");
  await dialog.getByTestId("share-sign-in").click();
  await expect(dialog).toHaveCount(0, { timeout: UI_MS });
  await expect(a.page.getByTestId("settings-sign-in")).toBeVisible({ timeout: UI_MS });
});
