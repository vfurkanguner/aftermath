// UI v2, Goal 5: "Join a shared board from the repo". The desktop app, signed in to an account
// (the fake Worker, `helpers/fake-oidc.ts`) whose organizations share boards, opens a project whose
// git `origin` is a GitHub repository. The board shows "Acme shares a project for this repo" with
// Join board / Keep local. Keep local hides that offer for good (after a relaunch too) and offers
// the next organization's board; Join board makes the board shared and keeps every local card.
//
// How this can fail (written before the test):
// - the app looks up the raw clone URL (or nothing) instead of the normalized remote, so no offer;
// - the banner shows without a matching board, or for a board that was kept local;
// - Keep local only hides it until the next launch;
// - Join board loses or moves the local cards, or the banner stays after joining.
// Also: the unit suites the review asked for (contracts, server, web, the Worker's route).
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { card, column, createCard, openBoardViaKey, readyBoard, workspace } from "./helpers/board";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeInstances, type Instance, launchInstance, relaunchInstance, UI_MS } from "./helpers/phase14";
import { accountEnv, signInAccount } from "./helpers/phase14-pairing";
import { rpcValue } from "./helpers/phase9";

const ROOT = join(import.meta.dirname, "..");
const ORIGIN = "git@github.com:Acme/App.git";
const REMOTE = "github.com/acme/app";
const ACME = { boardId: "b-acme-app-0001", teamId: "t-acme-000001", teamName: "Acme", name: "app", people: 4, members: ["furkan@acme.test", "ada@acme.test", "mia@acme.test", "kai@acme.test"] };
const LAB = { boardId: "b-lab-app-00002", teamId: "t-lab-0000002", teamName: "Lab", name: "app", people: 1, members: ["lee@lab.test"] };

type Sharing = { mode: "local" | "shared"; board: { boardId: string; orgName: string } | null; offer: { boardId: string } | null };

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

const banner = (inst: Instance) => inst.page.getByTestId("board-join-banner");
/** The project's board, open: restored by the layout after a relaunch, else opened with ⌘B. */
const ensureBoard = async (inst: Instance, projectId: string): Promise<void> => {
  const restored = await readyBoard(inst.page, projectId)
    .waitFor({ timeout: UI_MS })
    .then(() => true)
    .catch(() => false);
  if (!restored) await openBoardViaKey(inst.page, projectId);
};
const projectIdOf = async (inst: Instance): Promise<string> => (await workspace(inst.page)).projects[0]!.project.id;

test("ui-v2-board-join-keep-local-then-join", async () => {
  test.setTimeout(240_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  let a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  // The project's origin is the organization's repository (scp-like, mixed case, `.git`).
  execFileSync("git", ["remote", "add", "origin", ORIGIN], { cwd: a.repo });
  issuer.setSharedBoard("owner", REMOTE, ACME);
  issuer.setSharedBoard("owner", REMOTE, LAB);
  // A board shared for another repository is never offered here.
  issuer.setSharedBoard("owner", "github.com/acme/other", { ...ACME, boardId: "b-acme-other-01" });

  const projectId = await projectIdOf(a);
  await openBoardViaKey(a.page, projectId);
  await createCard(a.page, "backlog", "Local card one");

  // The offer: the normalized remote was looked up; the banner names the organization.
  await expect(banner(a)).toBeVisible({ timeout: UI_MS });
  expect(issuer.boardLookups()).toContain(REMOTE);
  await expect(banner(a)).toHaveAttribute("data-board-id", ACME.boardId);
  await expect(banner(a).getByTestId("board-join-title")).toHaveText("Acme shares a project for this repo");
  // As the design has it: the repo, how many people, and how many local cards come along.
  await expect(banner(a).getByTestId("board-join-org")).toHaveText("A");
  await expect(banner(a).getByTestId("board-join-body")).toHaveText("github.com/acme/app · 4 people · Your 1 local card comes along");
  await expect(banner(a).getByTestId("board-join-faces").locator('[data-slot="avatar"]')).toHaveCount(4);
  await expect(banner(a).getByTestId("board-join-keep-local")).toHaveText("Keep local");
  await expect(banner(a).getByTestId("board-join-join")).toHaveText("Join project");

  // Keep local: Acme's offer goes; the next organization's board for the repo is offered.
  await banner(a).getByTestId("board-join-keep-local").click();
  await expect(banner(a)).toHaveAttribute("data-board-id", LAB.boardId, { timeout: UI_MS });
  await expect(banner(a).getByTestId("board-join-title")).toHaveText("Lab shares a project for this repo");

  // Still kept local after a relaunch: Lab's board is offered, never Acme's again.
  a = await relaunchInstance(a);
  instances = [a];
  await ensureBoard(a, projectId);
  await expect(card(a.page, "Local card one")).toBeVisible({ timeout: UI_MS });
  await expect(banner(a)).toHaveAttribute("data-board-id", LAB.boardId, { timeout: UI_MS });
  await expect(banner(a).getByTestId("board-join-title")).toHaveText("Lab shares a project for this repo");
  await expect(banner(a).getByTestId("board-join-body")).toHaveText("github.com/acme/app · 1 person · Your 1 local card comes along");
  await expect(banner(a).getByTestId("board-join-faces").locator('[data-slot="avatar"]')).toHaveCount(1);
  await banner(a).getByTestId("board-join-keep-local").click();
  await expect(banner(a)).toHaveCount(0, { timeout: UI_MS });
  expect((await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId })).offer).toBeNull();

  // Kept local for good: a relaunch offers neither board again.
  const lookupsBefore = issuer.boardLookups().length;
  a = await relaunchInstance(a);
  instances = [a];
  await ensureBoard(a, projectId);
  await expect(card(a.page, "Local card one")).toBeVisible({ timeout: UI_MS });
  await expect.poll(() => issuer!.boardLookups().length, { timeout: UI_MS }).toBeGreaterThan(lookupsBefore);
  await expect(banner(a)).toHaveCount(0);

  // A new organization board for the repo is offered; Join board makes the board shared.
  const NEW = { boardId: "b-acme-app-0003", teamId: "t-acme-000003", teamName: "Acme Labs", name: "app" };
  issuer.setSharedBoard("owner", REMOTE, NEW);
  a = await relaunchInstance(a);
  instances = [a];
  await ensureBoard(a, projectId);
  await expect(banner(a)).toHaveAttribute("data-board-id", NEW.boardId, { timeout: UI_MS });
  await expect(banner(a).getByTestId("board-join-title")).toHaveText("Acme Labs shares a project for this repo");
  // A second local card: the count follows the board.
  await createCard(a.page, "backlog", "Local card two");
  await expect(banner(a).getByTestId("board-join-body")).toHaveText("github.com/acme/app · Your 2 local cards come along", { timeout: UI_MS });
  await banner(a).getByTestId("board-join-join").click();
  await expect(banner(a)).toHaveCount(0, { timeout: UI_MS });
  await expect(a.page.getByText("Joined Acme Labs's project")).toBeVisible({ timeout: UI_MS });

  // The local cards came along: both are still on the board, in Backlog.
  await expect(card(a.page, "Local card one")).toBeVisible();
  await expect(card(a.page, "Local card two")).toBeVisible();
  for (const title of ["Local card one", "Local card two"]) {
    await expect(column(a.page, "backlog").locator('[data-testid="card-title"]').getByText(title, { exact: true })).toBeVisible();
  }
  const joined = await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId });
  expect(joined.mode).toBe("shared");
  expect(joined.board?.boardId).toBe(NEW.boardId);
  expect(joined.board?.orgName).toBe("Acme Labs");
  expect(joined.offer).toBeNull();

  // Joined stays joined after a relaunch: no banner, the card still there.
  a = await relaunchInstance(a);
  instances = [a];
  await ensureBoard(a, projectId);
  await expect(card(a.page, "Local card one")).toBeVisible({ timeout: UI_MS });
  await expect(card(a.page, "Local card two")).toBeVisible();
  await expect.poll(async () => (await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId })).mode, { timeout: UI_MS }).toBe("shared");
  await expect(banner(a)).toHaveCount(0);
});

test("ui-v2-board-join-no-offer-without-a-match", async () => {
  test.setTimeout(180_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: accountEnv(issuer) });
  instances.push(a);
  await signInAccount({ issuer, browser }, a, "owner");
  // Another account's board for the same repo, and no origin at all: nothing is offered.
  issuer.setSharedBoard("ayse", REMOTE, ACME);
  const projectId = await projectIdOf(a);
  await openBoardViaKey(a.page, projectId);
  await createCard(a.page, "backlog", "Stays local");
  expect((await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId })).offer).toBeNull();
  await expect(banner(a)).toHaveCount(0);

  // With the origin set, the owner's account still is not a member of Ayşe's organization.
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/app"], { cwd: a.repo });
  const sharing = await rpcValue<Sharing>(a.page, "GetBoardSharing", { projectId });
  expect(issuer.boardLookups()).toContain(REMOTE);
  expect(sharing).toEqual({ mode: "local", board: null, offer: null });
  await expect(banner(a)).toHaveCount(0);
  await expect(card(a.page, "Stays local")).toBeVisible();
});

/** One unit-suite run in `cwd` (a package dir: its own vite config), verbose, no colours. */
const unitRun = (cwd: string, files: string[]): string => {
  const run = spawnSync(join(ROOT, "node_modules", ".bin", "vp"), ["test", "run", ...files, "--reporter=verbose"], {
    cwd,
    encoding: "utf8",
    timeout: 170_000,
    env: { ...process.env, CI: "1", NO_COLOR: "1", FORCE_COLOR: "0" },
  });
  // eslint-disable-next-line no-control-regex
  const out = `${run.stdout}\n${run.stderr}`.replace(/\u001b\[[0-9;]*m/g, "");
  expect(run.status, out.slice(-4000)).toBe(0);
  expect(out).not.toMatch(/\b\d+ failed\b/);
  return out;
};

test("ui-v2-board-join-unit-suites", async () => {
  test.setTimeout(400_000);
  // As the review asked: contracts (remoteKey), server (the sharing state, originUrl), web (the banner).
  const contracts = unitRun(join(ROOT, "packages", "contracts"), ["src/board-sharing.test.ts"]);
  for (const name of ["every clone URL of one repository gives one key", "anything that names no hosted repository has no key", "the banner title names the organization"]) {
    expect(contracts).toContain(name);
  }
  const server = unitRun(join(ROOT, "packages", "server"), ["src/kanban/board-sharing.test.ts", "src/git/remote.test.ts"]);
  for (const name of [
    "board sharing > a joined board is shared, with no offer and no lookup needed",
    "board sharing > a local board offers the first organization board for its remote that was not kept local",
    "board sharing > remembers a kept-local board once, newest last, up to the cap",
    "board sharing > reads the Worker's board: the team is the organization; people and a few members for the offer",
    "originUrl: the configured origin, read locally; null without one or outside a checkout",
  ]) {
    expect(server).toContain(name);
  }
  const web = unitRun(join(ROOT, "apps", "web"), ["src/board/board-join-banner.test.tsx"]);
  for (const name of [
    "nothing without an offer",
    "an offer, as the design has it: the organization, the repo, people, the local cards, faces and both actions",
    "counts read right, and what is not known is left out",
    "both actions wait while a join is in flight",
  ]) {
    expect(web).toContain(name);
  }
  // The Worker's route: members only, owners and admins share, normalized remotes only.
  const worker = unitRun(ROOT, ["infra/auth-worker/test/boards.test.ts"]);
  for (const name of [
    "shared boards > lists a team's board for a remote to its members only",
    "shared boards > answers the existing board when it is shared again, and only owners and admins share",
    "shared boards > refuses a remote that is not normalized",
  ]) {
    expect(worker).toContain(name);
  }
});
