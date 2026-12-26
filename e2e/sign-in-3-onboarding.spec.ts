// Sign-in 3 (spec 2026-12-11, "Desktop" → Onboarding): the desktop's first-launch setup.
//  - onboarding-first-launch: a first launch (no project, nothing stored) opens it at Welcome; this
//    build has no auth Worker, so there is no Sign in step; the machines step shows this Mac, no
//    other Macs and no Aftermath Cloud (not signed in); the projects step lists a repo found in the
//    home's Developer folder (added with one click) and adds another through the folder picker; a
//    relaunch mid-way reopens it at the same step; Preferences applies the theme at once and stores
//    the approvals choice, notifications on and computer use off; the phone step offers the app and
//    a pairing code ("Later" skips it); Finish closes it for good and shows the summary, whose
//    "Start a chat" closes it.
//  - onboarding-skip-all: Escape steps it aside, the paused card's "Skip setup" closes it for good
//    and a relaunch does not bring it back.
//  - onboarding-default-launch-leaves-nothing-over-the-window: a launch that does not ask for
//    onboarding (every other spec's) ends with nothing over the window; packaged, the launch helper
//    presses Escape, then the paused card's Skip setup, and the setup is stored done.
//  - onboarding-existing-user-offer: an upgrade (projects already there, nothing stored) is only
//    offered it, once: no dialog, a card; "Not now" and a relaunch show nothing.
//  - onboarding-sign-in-fake-worker: with the fake OIDC Worker as `AFTERMATH_AUTH_URL`, Settings →
//    "Run setup again" reopens it at Welcome with a Sign in step; signing in there goes through the
//    Worker; the phone step then offers the same account, turns remote access on and shows the QR.
//  - onboarding-every-theme: each step in every theme: title, description, the current step's
//    label, the progress and the rows read (4.5:1), the body and footer share one inset; a PNG per
//    theme and step.
//
// The frame (UI v2): a step list on the left (Sign in at its
// head once the build has a Worker, then a row per step; Welcome has none), "Step N of M" · Skip ·
// Continue under the step. The projects step's repositories are checkboxes Continue adds.
//
// How this can fail (written before the code):
// - existing specs find a modal over the window (the e2e default must keep it away);
// - it opens for an existing user on upgrade, or the offer comes back after "Not now";
// - Skip on a step, or Skip setup, is not stored, so a relaunch shows it again (or at Welcome);
// - the Sign in step shows without a Worker, or Skip for now is missing on it;
// - "Run setup again" does nothing, or opens it at the step it ended on.
//
// Safety: scratch homes only (launchApp), hidden windows, the fake Worker on loopback, no agent turn.
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { captureBrowser, type CaptureBrowser } from "./helpers/auth-browser";
import { streamValues } from "./helpers/board";
import { applyTheme, DS_THEMES, expectCssInEveryTheme } from "./helpers/design-system";
import { FAKE_ACCOUNTS, type FakeIssuer, startFakeIssuer } from "./helpers/fake-oidc";
import { disposeTracker, homeOf, launchTracked, newTracker, repoOf, type P10Home } from "./helpers/phase10";
import { disposeInstances, type Instance, launchInstance } from "./helpers/phase14";
import { accountEnv, capturedUrls, PAGE_SIGNED_IN } from "./helpers/phase14-pairing";
import { addProjectRpc, openSettings } from "./helpers/phase9";
import { stubFolderDialog } from "./helpers/project";
import { target } from "./helpers/target";

const UI_MS = 10_000;
const SHOTS = join(import.meta.dirname, "artifacts", "sign-in-3-onboarding");
/** Asks for onboarding as a real launch has it (every other spec's launch counts it as done). */
const ONBOARDING_ON = { AFTERMATH_TEST_ONBOARDING: "" } as const;
const STEPS_WITHOUT_WORKER = ["welcome", "workspace", "agents", "machines", "project", "prefs", "phone"];
/** The step list's rows: every step but Welcome; Sign in heads it when the build has a Worker. */
const ROWS_WITHOUT_WORKER = ["workspace", "agents", "machines", "project", "prefs", "phone"];
const ROWS_WITH_WORKER = ["sign-in", "workspace", "agents", "machines", "project", "prefs", "phone"];
/** The agents the Agents step looks for, in its order (`DETECTABLE_AGENTS`). */
const AGENTS = ["claude", "codex", "gemini", "antigravity", "muse"];

const tr = newTracker();
let live: Instance[] = [];
let issuer: FakeIssuer | undefined;
let browser: CaptureBrowser | undefined;

// Parallel: each test launches its own instance (and issuer and browser); the afterEach disposes
// them, so no test reads what another left.
test.describe.configure({ mode: "parallel" });
test.afterEach(async () => {
  await disposeTracker(tr);
  await disposeInstances(live);
  live = [];
  await browser?.close().catch(() => undefined);
  await issuer?.close().catch(() => undefined);
  browser = undefined;
  issuer = undefined;
});

const shot = async (page: Page, name: string): Promise<void> => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
};

const dialog = (page: Page): Locator => page.getByTestId("onboarding");

/** The step list's rows, in order. */
const stepIds = (page: Page): Promise<string[]> =>
  dialog(page).locator('[data-slot="stepper-step"]').evaluateAll((els) => els.map((el) => el.getAttribute("data-step") ?? ""));

/** The onboarding section of the server's settings, once `until` holds. */
async function storedOnboarding(page: Page, until: (o: { status: string; step: string; finished: string[] }) => boolean) {
  type O = { status: string; step: string; finished: string[] };
  const values = (await streamValues(page, "WatchSettings", {}, { until: (v) => v.some((x) => until((x as { onboarding: O }).onboarding)), ms: UI_MS })) as { onboarding: O }[];
  const hit = [...values].reverse().find((v) => until(v.onboarding));
  if (hit === undefined) throw new Error(`onboarding never matched: ${JSON.stringify(values.at(-1)?.onboarding)}`);
  return hit.onboarding;
}

const atStep = async (page: Page, step: string): Promise<void> => {
  await expect(dialog(page)).toHaveAttribute("data-step", step, { timeout: UI_MS });
};

const launchFresh = (h: P10Home) => launchTracked(tr, h, ONBOARDING_ON);

test("onboarding-first-launch", async () => {
  test.setTimeout(180_000);
  const h = homeOf(tr);
  // A repository where people keep code: the projects step finds it without the folder picker.
  const plantedRepo = join(h.home, "Developer", "found-api");
  mkdirSync(plantedRepo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: plantedRepo });
  execFileSync("git", ["remote", "add", "origin", "git@github.com:acme/found-api.git"], { cwd: plantedRepo });
  // As the app lists it: real (a temp HOME under /var is /private/var on macOS).
  const foundRepo = realpathSync(plantedRepo);
  const first = await launchFresh(h);
  const page = first.page;

  // First launch: open at Welcome, no Sign in row (no Worker in this run), no row current yet and
  // no Skip (Get started moves on); the list says every step can be skipped.
  await atStep(page, "welcome");
  expect(await stepIds(page)).toEqual(ROWS_WITHOUT_WORKER);
  await expect(dialog(page).locator('[aria-current="step"]')).toHaveCount(0);
  await expect(page.getByTestId("onboarding-skip")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-progress")).toHaveText("");
  // UI v3 (OnboardingSlack.dc.html): the frame is the window's own panel (8 px in from its sides
  // and bottom, under the 32 px top bar), a 240 px step list on its left; the list sits at the
  // panel's left edge, the step's body beside it.
  // Layout sizes (offsetWidth/Height), not the bounding box: the dialog opens with a short scale-in,
  // and a box read mid-animation is a pixel or two short.
  const layout = await dialog(page).evaluate((frame) => {
    const el = (id: string) => frame.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
    const list = el("onboarding-stepper");
    const body = el("onboarding-body");
    const left = (node: HTMLElement) => node.getBoundingClientRect().left - frame.getBoundingClientRect().left;
    return {
      w: frame.offsetWidth,
      h: frame.offsetHeight,
      listW: list.offsetWidth,
      listLeft: list.offsetLeft,
      bodyAfterList: left(body) >= left(list) + list.getBoundingClientRect().width - 1,
      view: { w: window.innerWidth, h: window.innerHeight },
    };
  });
  expect(Math.abs(layout.w - (layout.view.w - 16)), `frame width ${layout.w} in ${layout.view.w}`).toBeLessThanOrEqual(1);
  expect(Math.abs(layout.h - (layout.view.h - 40)), `frame height ${layout.h} in ${layout.view.h}`).toBeLessThanOrEqual(1);
  expect(Math.abs(layout.listW - 240), `list width ${layout.listW}`).toBeLessThanOrEqual(1);
  expect(layout.listLeft, "the list starts at the card's left edge").toBeLessThanOrEqual(1);
  expect(layout.bodyAfterList, "the step's body sits beside the list").toBe(true);
  await shot(page, "first-launch-welcome");
  await storedOnboarding(page, (o) => o.status === "open");

  // Workspace: signed out, so no organization to join: Just me picked, Create offered, and the
  // note asks for a work email. A pick is stored at once; Continue records the step.
  await page.getByTestId("onboarding-continue").click();
  await atStep(page, "workspace");
  await expect(dialog(page).locator('[aria-current="step"]')).toHaveAttribute("data-step", "workspace");
  await expect(page.getByTestId("onboarding-progress")).toHaveText("Step 1 of 6");
  await expect(page.getByTestId("onboarding-workspace-join")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-workspace-personal")).toHaveAttribute("data-picked", "true");
  await expect(page.getByTestId("onboarding-workspace-note")).toBeVisible();
  await page.getByTestId("onboarding-workspace-create").click();
  await expect(page.getByTestId("onboarding-workspace-create")).toHaveAttribute("aria-checked", "true");
  await storedOnboarding(page, (o) => (o as { workspace?: string }).workspace === "create");
  await page.getByTestId("onboarding-workspace-personal").click();
  await storedOnboarding(page, (o) => (o as { workspace?: string }).workspace === "personal");
  await shot(page, "first-launch-workspace");
  await page.getByTestId("onboarding-continue").click();

  // Agents: the four agents in order, each with its logo and a state once the look answers,
  // Claude Code the default and its accounts' state (the account CLI stand-in); skippable.
  await atStep(page, "agents");
  const agents = page.getByTestId("onboarding-agent");
  await expect(agents).toHaveCount(AGENTS.length, { timeout: UI_MS });
  expect(await agents.evaluateAll((els) => els.map((el) => el.getAttribute("data-agent")))).toEqual(AGENTS);
  await expect(agents.locator("[data-agent-logo]")).toHaveCount(AGENTS.length);
  await expect(page.getByTestId("onboarding-default-model")).toContainText("Claude", { timeout: UI_MS });
  // UI v3 (OnboardingSlack.dc.html), in every theme: the panel's 14 px corners, the description on
  // a 20 px line, Skip and Continue 30 high (Continue padded 12), agent rows of a group at least
  // 44 high with parts 12 apart, the default-model chip padded 10.
  await expectCssInEveryTheme(page, [
    [page.getByTestId("onboarding"), "border-top-left-radius", "14px"],
    [page.getByTestId("onboarding-body").locator("header p").first(), "line-height", "20px"],
    [page.getByTestId("onboarding-skip"), "height", "30px"],
    [page.getByTestId("onboarding-continue"), "height", "30px"],
    [page.getByTestId("onboarding-continue"), "padding-left", "12px"],
    [agents.first(), "min-height", "44px"],
    [agents.first(), "column-gap", "12px"],
    [page.getByTestId("onboarding-default-model"), "padding-left", "10px"],
  ]);
  await expect(agents.and(page.locator('[data-state="checking"]'))).toHaveCount(0, { timeout: UI_MS });
  // Each agent reads its own state (found on this runner's PATH or not), and its action follows:
  // one not on this Mac offers Install (its maker's page). Codex runs in Aftermath: like Claude
  // Code, its state comes from its accounts (the seeded codex-default), and it offers Sign in
  // when installed but not signed in. The others Aftermath can't run yet offer nothing when
  // installed.
  for (const id of AGENTS.slice(1)) {
    const row = agents.and(page.locator(`[data-agent="${id}"]`));
    const state = await row.getAttribute("data-state");
    const install = row.getByTestId("onboarding-agent-install");
    if (id === "codex" || id === "antigravity" || id === "muse") {
      expect(["ready", "needs-login", "missing"], `${id}: ${state}`).toContain(state);
      if (state === "missing") await expect(install).toHaveAttribute("href", /^https:\/\//);
      if (state === "needs-login") await expect(row.getByTestId("onboarding-agent-login")).toBeVisible();
      continue;
    }
    expect(["found", "absent"], `${id}: ${state}`).toContain(state);
    if (state === "absent") await expect(install).toHaveAttribute("href", /^https:\/\//);
    else await expect(install).toHaveCount(0);
  }
  const claudeState = await agents.first().getAttribute("data-state");
  expect(["ready", "needs-login", "missing"], `claude: ${claudeState}`).toContain(claudeState);
  await expect(page.getByTestId("onboarding-agents-status")).toHaveAttribute("data-ready", claudeState === "ready" ? "true" : "false");
  await expect(page.getByTestId("onboarding-agent-default")).toHaveCount(1);
  await expect(agents.first().getByTestId("onboarding-agent-default")).toBeVisible();
  await expect(page.getByTestId("onboarding-agents-status")).toBeVisible({ timeout: UI_MS });
  await shot(page, "first-launch-agents");
  await page.getByTestId("onboarding-skip").click();

  // Machines: one card of rows: this Mac ready; no other Macs; Aftermath Cloud needs an account
  // (none in this run), so its switch is off and can't be turned on, and there is no limit card.
  await atStep(page, "machines");
  await expect(dialog(page).getByRole("heading").first()).toHaveText("Where agents run");
  await expect(page.getByTestId("onboarding-progress")).toHaveText("Step 3 of 6");
  await expect(page.getByTestId("onboarding-machine-this-mac")).toContainText("Ready", { timeout: UI_MS });
  await expect(page.getByTestId("onboarding-machines-none")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("onboarding-cloud-unavailable")).toBeVisible({ timeout: UI_MS });
  await expect(page.getByTestId("onboarding-cloud-switch")).toHaveAttribute("aria-checked", "false");
  await expect(page.getByTestId("onboarding-cloud-switch")).toBeDisabled();
  await expect(page.getByTestId("onboarding-cloud-limit")).toHaveCount(0);
  await shot(page, "first-launch-machines");
  await page.getByTestId("onboarding-skip").click();

  // Projects: the repo found in ~/Developer (its origin read as host/owner/repo) is a checkbox with
  // its path and "Local board" (no organization shares it); picking it adds nothing yet. A folder
  // chosen through the picker (stubbed) is added at once and listed checked. Clone from GitHub is
  // offered. Continue adds the picked repository, then moves on.
  await atStep(page, "project");
  await expect(dialog(page).getByRole("heading").first()).toHaveText("Add your projects");
  const found = page.locator(`[data-testid="onboarding-repo-row"][data-path="${foundRepo}"]`);
  await expect(found).toBeVisible({ timeout: UI_MS });
  await expect(found).toHaveAttribute("data-remote", "github.com/acme/found-api");
  await expect(found).toContainText(foundRepo);
  await expect(found).toContainText("Local board");
  await expect(found).toHaveAttribute("aria-checked", "false");
  await found.click();
  await expect(found).toHaveAttribute("aria-checked", "true");
  await expect(page.getByTestId("onboarding-repo-board")).toHaveCount(0);
  const repo = repoOf(tr);
  await stubFolderDialog(first.app, repo);
  await page.getByTestId("onboarding-project-add").click();
  const chosen = page.getByTestId("onboarding-project-row");
  await expect(chosen).toHaveCount(1, { timeout: UI_MS });
  await expect(chosen).toHaveAttribute("aria-checked", "true");
  await page.getByTestId("onboarding-project-clone").click();
  await expect(page.getByTestId("onboarding-clone-input")).toBeVisible();
  await shot(page, "first-launch-project");
  const stored = await storedOnboarding(page, (o) => o.step === "project");
  expect(stored.finished).toEqual(["welcome", "workspace"]);
  await page.getByTestId("onboarding-continue").click();
  await atStep(page, "prefs");
  await streamValues(page, "WatchWorkspace", {}, { until: (v) => v.some((x) => (x as { projects: unknown[] }).projects.length === 2), ms: UI_MS });
  await storedOnboarding(page, (o) => o.step === "prefs");

  // A relaunch mid-way reopens it at the same step, though projects are there now.
  await first.app.close();
  tr.apps.splice(tr.apps.indexOf(first), 1);
  const again = await launchFresh(h);
  await atStep(again.page, "prefs");
  await expect(again.page.getByTestId("onboarding-offer")).toHaveCount(0);
  // The workspace pick survives the relaunch with the progress.
  expect((stored as { workspace?: string }).workspace).toBe("personal");
  await storedOnboarding(again.page, (o) => (o as { workspace?: string }).workspace === "personal");

  // Preferences: a theme applies at once; Approvals is stored for new chats; notifications on and
  // computer use off (its default) as Settings has them.
  const html = again.page.locator("html");
  await again.page.getByTestId("onboarding-theme-midnight").click();
  await expect(html).toHaveAttribute("data-theme", "midnight");
  await expect(again.page.getByTestId("onboarding-theme-midnight")).toHaveAttribute("aria-checked", "true");
  await again.page.getByTestId("onboarding-theme-graphite").click();
  await expect(html).toHaveAttribute("data-theme", "graphite");
  // UI v3: a theme swatch is 84 by 52.
  const swatch = again.page.getByTestId("onboarding-theme-graphite").locator("span").first();
  await expectCssInEveryTheme(again.page, [
    [swatch, "width", "84px"],
    [swatch, "height", "52px"],
  ]);
  await expect(again.page.getByTestId("approvals-mode")).toHaveAttribute("data-value", "auto", { timeout: UI_MS });
  await again.page.getByTestId("approvals-mode-ask").click();
  await expect(again.page.getByTestId("approvals-mode")).toHaveAttribute("data-value", "ask", { timeout: UI_MS });
  await streamValues(again.page, "WatchSettings", {}, { until: (v) => v.some((x) => (x as { sandbox: { newChatMode?: string } }).sandbox.newChatMode === "ask"), ms: UI_MS });
  await expect(again.page.getByTestId("onboarding-notify")).toHaveAttribute("data-checked", "true");
  await expect(again.page.getByTestId("onboarding-computer")).toHaveAttribute("data-checked", "false");
  await shot(again.page, "first-launch-prefs");

  // Phone: the app, then a pairing code; without a Worker, no "same account" line. Later skips it.
  await again.page.getByTestId("onboarding-continue").click();
  await atStep(again.page, "phone");
  await expect(again.page.getByTestId("onboarding-phone-download")).toBeVisible();
  await expect(again.page.getByTestId("onboarding-phone-qr-row")).toBeVisible();
  // UI v2 audit detail pass: a step's number is a 22 px tile with 6 px corners, 10 from its words.
  const qrRow = again.page.getByTestId("onboarding-phone-qr-row");
  const stepNumber = qrRow.locator(":scope > span").first();
  await expectCssInEveryTheme(again.page, [
    [qrRow, "column-gap", "10px"],
    [stepNumber, "width", "22px"],
    [stepNumber, "height", "22px"],
    [stepNumber, "border-top-left-radius", "6px"],
  ]);
  await expect(again.page.getByTestId("onboarding-phone-account")).toHaveCount(0);
  await expect(again.page.getByTestId("onboarding-skip")).toHaveText("Later");
  await expect(again.page.getByTestId("onboarding-continue")).toHaveText(/Finish/);
  await shot(again.page, "first-launch-phone");

  // Finish: gone, stored done with the steps gone through; the summary says what is set up and
  // offers first chats in the first project.
  await again.page.getByTestId("onboarding-continue").click();
  await expect(dialog(again.page)).toHaveCount(0, { timeout: UI_MS });
  const done = await storedOnboarding(again.page, (o) => o.status === "done");
  expect(done.finished).toEqual(["welcome", "workspace", "project", "prefs", "phone"]);
  const summary = again.page.getByTestId("onboarding-done");
  await expect(summary).toBeVisible({ timeout: UI_MS });
  // UI v3: the summary is a card of rows (Workspace, Agents, Machines, Projects), each value beside
  // its name.
  await expect(again.page.getByTestId("onboarding-summary")).toContainText("2 added");
  await expect(again.page.getByTestId("onboarding-summary")).toContainText("Just me");
  await expect(again.page.getByTestId("onboarding-summary-line")).toHaveCount(4);
  await expect(again.page.getByTestId("onboarding-starter")).toHaveCount(3);
  // UI v3 (OnboardingSlack.dc.html, done): the title "You are set" 22/28 at 600 (text-ui-moment
  // survives cn beside text-text), the summary a 12 px card of 40 px rows, the "Try first" prompts
  // 40 px rows at 13 px, 2 apart.
  const doneTitle = summary.getByRole("heading", { name: "You are set" });
  await expect(doneTitle).toBeVisible();
  const starter = again.page.getByTestId("onboarding-starter").first();
  await expectCssInEveryTheme(again.page, [
    [doneTitle, "font-size", "22px"],
    [doneTitle, "line-height", "28px"],
    [doneTitle, "font-weight", "600"],
    [again.page.getByTestId("onboarding-summary"), "border-top-left-radius", "12px"],
    [again.page.getByTestId("onboarding-summary-line").first(), "height", "40px"],
    [starter.locator(".."), "row-gap", "2px"],
    [starter, "height", "40px"],
    [starter, "padding-left", "12px"],
    [starter, "font-size", "13px"],
  ]);
  await shot(again.page, "first-launch-done");
  await again.page.getByTestId("onboarding-done-chat").click();
  await expect(summary).toHaveCount(0, { timeout: UI_MS });

  // Settings → General → Run setup again: back at Welcome.
  const panel = await openSettings(again.page, "general");
  await panel.getByTestId("settings-run-setup").click();
  await expect(again.page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  await atStep(again.page, "welcome");
  await shot(again.page, "run-setup-again");
});

test("onboarding-skip-all", async () => {
  test.setTimeout(120_000);
  const h = homeOf(tr);
  const first = await launchFresh(h);
  await atStep(first.page, "welcome");
  // Escape steps aside; the paused card's Skip setup ends it.
  await first.page.keyboard.press("Escape");
  await expect(first.page.getByTestId("onboarding-paused")).toBeVisible({ timeout: UI_MS });
  await first.page.getByTestId("onboarding-skip-all").click();
  await expect(dialog(first.page)).toHaveCount(0, { timeout: UI_MS });
  await storedOnboarding(first.page, (o) => o.status === "done");
  await first.app.close();
  tr.apps.splice(tr.apps.indexOf(first), 1);

  const again = await launchFresh(h);
  // The app is up and settled: the sidebar's Add project is there, and no setup over it.
  await expect(again.page.getByTestId("add-project")).toBeVisible({ timeout: UI_MS });
  await storedOnboarding(again.page, (o) => o.status === "done");
  await expect(dialog(again.page)).toHaveCount(0);
  await expect(again.page.getByTestId("onboarding-offer")).toHaveCount(0);
});

test("onboarding-default-launch-leaves-nothing-over-the-window", async () => {
  // Every other spec launches without asking for onboarding. In the dev build that counts it as
  // done; the packaged build ignores test switches and shows it for real, so the launch helper
  // steps it aside (Escape: the dialog has no Skip setup of its own) and ends it from the paused
  // card. Either way nothing is left over the window: no dialog, no paused card, no offer.
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const { page } = await launchTracked(tr, h);
  await expect(page.getByTestId("add-project")).toBeVisible({ timeout: UI_MS });
  // Packaged: the skip runs in the background once the dialog shows; wait until it is stored done
  // (Skip setup clicked on the paused card), so the checks below are not made before it showed.
  if (target() === "packaged") {
    type O = { status: string };
    await streamValues(page, "WatchSettings", {}, { until: (v) => v.some((x) => (x as { onboarding: O }).onboarding.status === "done"), ms: 70_000 });
  }
  await expect(dialog(page)).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("onboarding-paused")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("onboarding-offer")).toHaveCount(0);
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  // The window takes input: Add project is reachable, not under an overlay.
  await page.getByTestId("add-project").hover();
  await shot(page, "default-launch-clear");
});

test("onboarding-existing-user-offer", async () => {
  test.setTimeout(150_000);
  const h = homeOf(tr);
  // An install from before onboarding: a project, nothing stored (the e2e default writes nothing).
  const before = await launchTracked(tr, h);
  await addProjectRpc(before.page, repoOf(tr));
  await before.app.close();
  tr.apps.splice(tr.apps.indexOf(before), 1);

  const upgraded = await launchFresh(h);
  const offer = upgraded.page.getByTestId("onboarding-offer");
  await expect(offer).toBeVisible({ timeout: UI_MS });
  await expect(dialog(upgraded.page)).toHaveCount(0);
  await shot(upgraded.page, "existing-user-offer");
  // Offered once: stored done as it shows, before any answer (ignoring it never brings it back).
  await storedOnboarding(upgraded.page, (o) => o.status === "done");
  await expect(offer).toBeVisible();
  await upgraded.page.getByTestId("onboarding-offer-dismiss").click();
  await expect(offer).toHaveCount(0, { timeout: UI_MS });
  await storedOnboarding(upgraded.page, (o) => o.status === "done");
  await upgraded.app.close();
  tr.apps.splice(tr.apps.indexOf(upgraded), 1);

  const later = await launchFresh(h);
  await expect(later.page.getByTestId("sidebar-recent")).toBeAttached({ timeout: UI_MS });
  await storedOnboarding(later.page, (o) => o.status === "done");
  await expect(later.page.getByTestId("onboarding-offer")).toHaveCount(0);
  await expect(dialog(later.page)).toHaveCount(0);
});

test("onboarding-offer-then-run-setup-again-never-comes-back", async () => {
  // The offer is up and the owner runs setup from Settings instead: once that setup is skipped
  // (or finished), the one-time offer must not reappear in the same window.
  test.setTimeout(150_000);
  const h = homeOf(tr);
  const before = await launchTracked(tr, h);
  await addProjectRpc(before.page, repoOf(tr));
  await before.app.close();
  tr.apps.splice(tr.apps.indexOf(before), 1);

  const { page } = await launchFresh(h);
  const offer = page.getByTestId("onboarding-offer");
  await expect(offer).toBeVisible({ timeout: UI_MS });
  await storedOnboarding(page, (o) => o.status === "done");

  // Settings → General → Setup: the hint names the current steps.
  const panel = await openSettings(page, "general");
  await expect(panel.getByTestId("settings-setup")).toContainText("Sign-in, your workspace, agents, machines, projects, preferences and your phone");
  await panel.getByTestId("settings-run-setup").click();
  await expect(page.getByTestId("settings-panel")).toHaveCount(0, { timeout: UI_MS });
  await atStep(page, "welcome");
  await expect(offer).toHaveCount(0);

  // Skip the whole setup (Escape, then the paused card's Skip setup): no offer afterwards.
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("onboarding-paused")).toBeVisible({ timeout: UI_MS });
  await page.getByTestId("onboarding-skip-all").click();
  await expect(dialog(page)).toHaveCount(0, { timeout: UI_MS });
  await storedOnboarding(page, (o) => o.status === "done");
  await expect(page.getByTestId("onboarding-paused")).toHaveCount(0);
  await expect(offer).toHaveCount(0);
  await shot(page, "offer-not-back-after-setup");
});

test("onboarding-sign-in-fake-worker", async () => {
  test.skip(target() === "packaged", "the packaged app ignores test switches (the fake Worker's URL among them)");
  test.setTimeout(180_000);
  issuer = await startFakeIssuer();
  browser = await captureBrowser();
  const a = await launchInstance("A", { env: { ...accountEnv(issuer), AFTERMATH_TEST_REMOTE_BIND: "127.0.0.1", AFTERMATH_TEST_BONJOUR_TYPE: `_aftermath-e2e-${Date.now().toString(16)}._tcp` } });
  live.push(a);
  const page = a.page;

  // Settings → Run setup again: Welcome, now with the Sign in step.
  const panel = await openSettings(page, "general");
  await panel.getByTestId("settings-run-setup").click();
  await atStep(page, "welcome");
  expect(await stepIds(page)).toEqual(ROWS_WITH_WORKER);
  await page.getByTestId("onboarding-continue").click();
  await atStep(page, "sign-in");

  // Sign in: optional ("Skip for now"), and through the Worker in the browser.
  await expect(page.getByTestId("onboarding-skip")).toHaveText("Skip for now");
  // Skipped, the Sign in row is still a step to do: no success check, as if signed in.
  await page.getByTestId("onboarding-skip").click();
  await atStep(page, "workspace");
  const signInRow = dialog(page).locator('[data-slot="stepper-step"][data-step="sign-in"]');
  await expect(signInRow).toHaveAttribute("data-state", "next");
  await expect(signInRow).toContainText("Sign in");
  await signInRow.click();
  await atStep(page, "sign-in");
  // The sign-in screens: Apple, Google and an email link (the fake Worker lists no ways in: all show).
  await expect(page.getByTestId("sign-in-screen")).toHaveAttribute("data-screen", "start", { timeout: UI_MS });
  await expect(page.getByTestId("sign-in-apple")).toHaveText("Continue with Apple");
  await expect(page.getByTestId("sign-in-google")).toHaveText("Continue with Google");
  await expect(page.getByTestId("sign-in-email")).toHaveText("Continue with email");
  // P8c: Terms, Privacy and Help under the sign-in screens, getaftermath.co pages opened in the browser.
  const legal = page.getByTestId("onboarding-legal").getByTestId("onboarding-legal-link");
  await expect(legal).toHaveText(["Terms", "Privacy", "Help"]);
  expect(await legal.evaluateAll((links) => links.map((l) => [(l as HTMLAnchorElement).href, (l as HTMLAnchorElement).target]))).toEqual([
    ["https://getaftermath.co/terms", "_blank"],
    ["https://getaftermath.co/privacy", "_blank"],
    ["https://getaftermath.co/help", "_blank"],
  ]);
  await shot(page, "sign-in-step");

  // Email: the address (checked here first), then "Check your email" for it; back out again.
  await expect(page.getByTestId("sign-in-skip-note")).toBeVisible();
  await page.getByTestId("sign-in-email-input").fill("not-an-address");
  await page.getByTestId("sign-in-email").click();
  await expect(page.getByTestId("sign-in-email-input")).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByTestId("sign-in-email-invalid")).toBeVisible();
  await shot(page, "sign-in-email-invalid");
  const beforeEmail = (await capturedUrls(a)).length;
  await page.getByTestId("sign-in-email-input").fill("ada@example.com");
  await page.getByTestId("sign-in-email").click();
  await expect(page.getByTestId("sign-in-screen")).toHaveAttribute("data-screen", "check", { timeout: UI_MS });
  await expect(page.getByTestId("sign-in-check-email")).toHaveText("ada@example.com");
  // The app cannot see the Worker's answer: it says a link was asked for and points at the tab.
  await expect(page.getByTestId("sign-in-screen")).toContainText("We asked for a sign-in link to ada@example.com");
  await expect(page.getByTestId("sign-in-check-browser")).toHaveText("No email after a minute? The browser tab says if it could not be sent");
  await expect(page.getByTestId("sign-in-check-waiting")).toHaveText("Waiting for the link", { timeout: UI_MS });
  await expect(page.getByTestId("sign-in-resend")).toBeDisabled();
  await expect(page.getByTestId("sign-in-resend")).toHaveText(/^Resend in \d:\d\d$/);
  await expect.poll(() => capturedUrls(a).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(beforeEmail);
  await shot(page, "sign-in-check-email");
  await page.getByTestId("sign-in-other-email").click();
  await expect(page.getByTestId("sign-in-screen")).toHaveAttribute("data-screen", "start");
  // Back on start: the link's attempt is cancelled (nothing waits), the address is kept to edit.
  await expect(page.getByTestId("sign-in-email-input")).toHaveValue("ada@example.com");
  await expect(page.getByTestId("onboarding-sign-in-pending")).toHaveCount(0, { timeout: UI_MS });
  await expect(page.getByTestId("sign-in-google")).toBeEnabled();
  // The cancelled link's sign-in, opened late, signs no one in.
  const lateLink = await browser.follow((await capturedUrls(a)).at(-1)!);
  await expect(lateLink.getByTestId("auth-result")).toHaveText("This sign-in didn't finish", { timeout: UI_MS });
  await lateLink.close();
  await expect(page.getByTestId("sign-in-screen")).toHaveAttribute("data-screen", "start");

  const before = (await capturedUrls(a)).length;
  await page.getByTestId("sign-in-google").click();
  await expect.poll(() => capturedUrls(a).then((u) => u.length), { timeout: UI_MS }).toBeGreaterThan(before);
  await expect(page.getByTestId("onboarding-sign-in-pending")).toBeVisible({ timeout: UI_MS });
  issuer.setNextLogin("owner");
  const authPage = await browser.follow((await capturedUrls(a)).at(-1)!);
  await expect(authPage.getByTestId("auth-result")).toHaveText(PAGE_SIGNED_IN, { timeout: UI_MS });
  await authPage.close();
  const owner = FAKE_ACCOUNTS.owner;
  await expect(page.getByTestId("onboarding-sign-in-state")).toHaveAttribute("data-signed-in", "true", { timeout: UI_MS });
  await expect(page.getByTestId("onboarding-sign-in-state")).toHaveText(`${owner.name} · ${owner.email}`);
  // The list's head now reads "Signed in" with the email.
  const signedInRow = dialog(page).locator('[data-slot="stepper-step"][data-step="sign-in"]');
  await expect(signedInRow).toContainText("Signed in");
  await expect(signedInRow).toContainText(owner.email);
  expect(issuer.requests().some((p) => p === "/auth" || p === "/authorize"), "the browser went to the Worker").toBe(true);
  // Continue with Google told the Worker which way in (its provider hint), and no address.
  const authorize = issuer.authorizeQueries().at(-1);
  expect(authorize?.get("provider"), "the Worker got the Google hint").toBe("google");
  expect(authorize?.has("login_hint"), "no email hint on a Google sign-in").toBe(false);
  await shot(page, "sign-in-step-signed-in");

  // Workspace, signed in: the email's domain is checked; no host knows organizations yet, so no
  // Join row and the note names the domain (a public provider's names none).
  await page.getByTestId("onboarding-continue").click();
  await atStep(page, "workspace");
  await expect(page.getByTestId("onboarding-workspace-join")).toHaveCount(0);
  await expect(page.getByTestId("onboarding-workspace-personal")).toHaveAttribute("data-picked", "true");
  const ownerDomain = owner.email.slice(owner.email.indexOf("@"));
  await expect(page.getByTestId("onboarding-workspace-note")).toContainText(ownerDomain);
  await shot(page, "workspace-step-signed-in");
  for (const step of ["agents", "machines", "project", "prefs", "phone"]) {
    await page.getByTestId("onboarding-continue").click();
    await atStep(page, step);
    if (step !== "machines") continue;
    // A cloud machine is sold by the hour: its price is said first, and an empty balance can't create one.
    issuer.setCloudBalance(0);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.getByTestId("onboarding-cloud-switch").click({ timeout: UI_MS });
    await expect(page.getByTestId("onboarding-cloud-price")).toContainText("$0.20 an hour", { timeout: UI_MS });
    await page.getByTestId("onboarding-cloud-limit-input").fill("50");
    await expect(page.getByTestId("onboarding-cloud-needs-balance")).toContainText("Your cloud balance is $0.");
    await expect(page.getByTestId("onboarding-cloud-turn-on")).toBeDisabled();
    await shot(page, "sign-in-cloud-needs-balance");
    issuer.setCloudBalance(5000);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.getByTestId("onboarding-cloud-turn-on")).toBeEnabled({ timeout: UI_MS });
    await page.getByTestId("onboarding-cloud-cancel").click();
  }

  // Phone: the same account (remote access is on), and the QR code.
  const account = page.getByTestId("onboarding-phone-account");
  await expect(account).toHaveAttribute("data-ready", "true", { timeout: UI_MS });
  // Signing in turned remote access on by itself (`autoEnableForAccount`).
  await expect(account).toContainText(owner.email, { timeout: UI_MS });
  await page.getByTestId("onboarding-phone-qr-show").click();
  await expect(page.getByTestId("remote-phone-qr")).toBeVisible({ timeout: UI_MS });
  await shot(page, "phone-step-qr");
  await page.getByTestId("onboarding-continue").click();
  await expect(dialog(page)).toHaveCount(0, { timeout: UI_MS });
  const done = await storedOnboarding(page, (o) => o.status === "done");
  expect(done.finished).toEqual(["welcome", "sign-in", "workspace", "agents", "machines", "project", "prefs", "phone"]);
  // The summary follows Finish; Escape closes it.
  await expect(page.getByTestId("onboarding-done")).toBeVisible({ timeout: UI_MS });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("onboarding-done")).toHaveCount(0, { timeout: UI_MS });
});

/**
 * The colour of `el`'s text and of the surface under it, as RGB (a canvas resolves `color-mix`).
 * A translucent fill (the picked card's `bg-selection`, a tint at 18 %) is blended over the fills
 * beneath it down to the first opaque one, as the screen shows it; read alone, the canvas would
 * return the full-strength tint and the ratio would be wrong.
 */
const textOnFill = (el: Locator) =>
  el.evaluate((node) => {
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
    ctx.canvas.width = 1;
    ctx.canvas.height = 1;
    const rgba = (color: string): [number, number, number, number] => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r!, g!, b!, a! / 255];
    };
    const layers: Array<[number, number, number, number]> = [];
    for (let fill: Element | null = node; fill !== null; fill = fill.parentElement) {
      const layer = rgba(getComputedStyle(fill).backgroundColor);
      if (layer[3] === 0) continue;
      layers.push(layer);
      if (layer[3] === 1) break;
    }
    let bg: [number, number, number] = [255, 255, 255];
    for (const [r, g, b, a] of layers.reverse()) bg = [r * a + bg[0] * (1 - a), g * a + bg[1] * (1 - a), b * a + bg[2] * (1 - a)];
    const [r, g, b] = rgba(getComputedStyle(node).color);
    return { fg: [r, g, b] as [number, number, number], bg };
  });

const contrast = (a: readonly number[], b: readonly number[]): number => {
  const lum = (c: readonly number[]) => {
    const [r, g, b2] = c.map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

test("onboarding-every-theme", async () => {
  test.setTimeout(240_000);
  const h = homeOf(tr);
  const { page } = await launchFresh(h);
  await atStep(page, "welcome");
  const frame = dialog(page);
  // The step's body and the footer under it start at one inset (UI v3: 28 px).
  const insets = await Promise.all(["onboarding-body", "onboarding-footer"].map((id) => page.getByTestId(id).evaluate((el) => getComputedStyle(el).paddingLeft)));
  expect(new Set(insets).size, `one inset: ${JSON.stringify(insets)}`).toBe(1);
  const worst: Record<string, number> = {};
  for (const step of STEPS_WITHOUT_WORKER) {
    await atStep(page, step);
    const texts = [
      frame.getByRole("heading").first(),
      frame.locator('[data-slot="dialog-description"]'),
      // The current step's label (Welcome has none current: the first row's), and the progress.
      (step === "welcome" ? frame.locator('[data-slot="stepper-step"]').first() : frame.locator('[aria-current="step"]')).locator("span").last(),
      // UI v3: the progress is bars (its words are for screen readers) and the list has no foot note.
      // A step's first row (the workspace step's first choice card, by its title); the projects
      // step on a fresh home has none, only its "none found" note.
      // Preferences and Phone: a theme's name, a phone line.
      frame.locator('[data-testid="onboarding-step-welcome"] .font-semibold, [data-slot="list-item"], [data-slot="choice-title"], [data-slot="onboarding-row-title"], [data-testid="onboarding-project-none"]').first(),
    ];
    for (const theme of DS_THEMES) {
      await applyTheme(page, theme);
      const ratios = await Promise.all(texts.map(async (el) => {
        const { fg, bg } = await textOnFill(el);
        return contrast(fg, bg);
      }));
      const min = Math.min(...ratios);
      worst[`${step}/${theme.id}`] = min;
      expect(min, `${step} in ${theme.id}: text on its surface`).toBeGreaterThanOrEqual(4.5);
      await shot(page, `theme-${step}-${theme.id}`);
    }
    if (step !== "phone") await page.getByTestId(step === "welcome" ? "onboarding-continue" : "onboarding-skip").click();
  }
});
