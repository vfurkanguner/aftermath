import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, type Page, test } from "@playwright/test";
import { launchApp, makeTempRoot, removeTempRoot, type Launched } from "./helpers/launch";
import { rawRpc } from "./helpers/observe";
import { openThreadPanel, threadOf } from "./helpers/phase10";
import { addProjectRpc, rpcValue, sendRpc, storedEvents, waitTurnEnd } from "./helpers/phase9";
import { makeGitRepo } from "./helpers/project";
import { createReporter } from "./helpers/report";

/*
 * Computer use with per-app approval (card 2026-12-11), on the real built app with the scripted
 * agent (`fixtures/agent/phase-16-computer`) and a fake app target standing in for the helper's
 * `--computer` mode (`fixtures/computer/fake-helper.mjs`: a full-tier "Fake Notes" whose top-left
 * corner is a link, and Safari, a browser). Nothing here touches a real app or asks macOS anything:
 * the switch is turned on by RPC, not by the Settings toggle (which asks macOS).
 *  - computer-off-until-turned-on: no `aftermath-computer` on an owner turn while the switch is off.
 *  - computer-access-per-app: an Auto-mode chat still asks; the dialog lists each app with its tier;
 *    the owner allows Fake Notes only; screenshots of it come back, Safari is refused.
 *  - computer-tiers-and-links: Safari granted is read-only (a click is refused); a click on Fake
 *    Notes' link is refused; a click elsewhere and typing go through.
 *  - computer-settings-revoke-audit: Settings › Computer use lists the grants and the audited
 *    actions; Revoke ends the grant at once; the audit file has every action.
 *  - computer-stop-halts: Stop during an action that never ends ends the turn at once, and the
 *    queued action after it does not run.
 *  - computer-permissions-belong-to-helper (decision 2026-12-12): turning the feature on in Settings
 *    asks the computer-use helper (its own macOS identity) for its permissions, never Aftermath's
 *    main; and a child process of Aftermath (as an agent's Bash) can do no more than before: its own
 *    Screen Recording and Accessibility, read by the device helper's `--tcc-probe`, are unchanged.
 *    Never skipped: both this and the next test need `pnpm build:device-helper` to have run.
 *  - computer-use-app-refuses-other-callers (review rounds 4-5): a command the server itself spawns
 *    (as for an MCP server from a repo's .mcp.json) that `exec`s the real "Aftermath Computer Use"
 *    launcher, fd 3 on another server pipe, gets no request through the handshake: refused ("caller").
 *    Never skipped: it needs the real app built, and passes only on the launcher's own "caller"
 *    refusal (a sandbox denial, where the launcher never ran, fails it).
 */

const report = createReporter("phase-16");
const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = resolve(here, "fixtures/agent/phase-16-computer");
const FAKE_HELPER = resolve(here, "fixtures/computer/fake-helper.mjs");
const SERVER = "aftermath-computer";
const NOTES = "dev.aftermath.fake.notes";
const SAFARI = "com.apple.Safari";
const CONNECT_MS = 20_000;
const UI_MS = 15_000;
const TURN_MS = 60_000;
/** The fake helper logs each op it is asked for here (who was asked for the permissions). */
let helperLog = "";
/** A plain child of Aftermath reads its own macOS permissions with this (built by build:device-helper). */
const TCC_PROBE = resolve(here, "../apps/device-helper/.build/release/aftermath-device-helper");
/** The real computer-use app's launcher (built by build:device-helper), as a child of Aftermath would find it. */
const COMPUTER_USE_EXE = resolve(here, "../apps/device-helper/.build/release/Aftermath Computer Use.app/Contents/MacOS/aftermath-computer-use");

// Serial on purpose: one ordered flow. beforeAll launches one app and opens one chat, and each test
// continues that chat (and reads the audit log the earlier tests wrote).
test.describe.configure({ mode: "serial" });

let launched: Launched | null = null;
let root = "";
let repoDir = "";
let projectId = "";
let threadId = "";
const P = (): Page => launched!.page;
const tool = (name: string): string => `mcp__${SERVER}__${name}`;
const auditLines = (): Array<Record<string, unknown>> => {
  const file = join(launched!.dataDir, "computer-use", "audit.log");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
};

test.beforeAll(async () => {
  test.setTimeout(180_000);
  const temp = makeTempRoot();
  root = temp.root;
  helperLog = join(root, "computer-helper-ops.log");
  launched = await launchApp(
    { AFTERMATH_TEST_SCRIPTED_AGENT: FIXTURES, AFTERMATH_TEST_COMPUTER_HELPER: FAKE_HELPER, AFTERMATH_TEST_COMPUTER_LOG: helperLog },
    { dataDir: temp.dataDir },
  );
  await expect(P().getByTestId("server-status")).toHaveText(/^Connected/, { timeout: CONNECT_MS });
  const repo = makeGitRepo();
  repoDir = dirname(repo);
  projectId = await addProjectRpc(P(), repo);
  // Auto mode: the access request must ask anyway.
  threadId = (await threadOf(P(), projectId, "Computer tour", { permissionMode: "auto" })).id;
  // Computer use is for unsandboxed owner chats only (a sandboxed chat never gets the tools).
  const unsandboxed = await rpcValue<{ sandbox: string }>(P(), "SetThreadSandbox", { threadId, sandbox: "off" });
  expect(unsandboxed.sandbox, "the chat runs unsandboxed (computer use is never offered to a sandboxed one)").toBe("off");
  await openThreadPanel(P(), { id: threadId, title: "Computer tour" });
});

test.afterAll(async () => {
  await launched?.cleanup().catch(() => undefined);
  if (repoDir !== "") rmSync(repoDir, { recursive: true, force: true });
  if (root !== "") removeTempRoot(root);
  report.writeReport();
});

test.afterEach(async ({}, info) => {
  if (info.status !== "passed" && launched !== null) await report.screenshot(P(), info.title, "failure").catch(() => undefined);
  report.record(info.title, info.status ?? "unknown", info.duration);
});

type Outcome = { name: string; output: string; isError: boolean };

const outcomes = (turnId: string): Outcome[] => {
  const events = storedEvents(launched!.dataDir, threadId).filter((e) => e.turnId === turnId);
  const results = new Map(events.filter((e) => e.type === "tool-result").map((e) => [String(e.body.toolCallId), e.body] as const));
  return events
    .filter((e) => e.type === "tool-call")
    .map((e) => {
      const r = results.get(String(e.body.toolCallId));
      return { name: String(e.body.name), output: String(r?.output ?? ""), isError: r?.isError === true };
    });
};

const turn = async (prompt: string): Promise<Outcome[]> => {
  const turnId = await sendRpc(P(), threadId, prompt);
  await waitTurnEnd(launched!.dataDir, threadId, turnId, TURN_MS);
  return outcomes(turnId);
};

const setSwitch = (claudeUsesApps: boolean) => rpcValue(P(), "UpdateSettings", { computer: { claudeUsesApps } });

/** Asks for `apps`, answers in the dialog (switching off `refuse`), and returns the tool's outcome. */
const askFor = async (apps: string, refuse: ReadonlyArray<string> = []): Promise<Outcome[]> => {
  const turnId = await sendRpc(P(), threadId, `cask ${apps}`);
  const card = P().locator('[data-testid="approval-card"][data-computer="pending"]');
  await expect(card).toBeVisible({ timeout: UI_MS });
  for (const app of refuse) await card.locator(`[data-testid="computer-access-app"][data-app="${app}"]`).getByTestId("computer-access-toggle").click();
  await card.getByTestId("approval-approve").click();
  await waitTurnEnd(launched!.dataDir, threadId, turnId, TURN_MS);
  return outcomes(turnId);
};

test("computer-off-until-turned-on", async () => {
  const off = await turn("ctools");
  expect(off[0]?.output ?? "").not.toContain(SERVER);
  await setSwitch(true);
  const on = await turn("ctools");
  expect(on[0]?.output ?? "").toContain(`${SERVER}: `);
  const listed = await turn("capps");
  expect(listed[0]?.isError, listed[0]?.output).toBe(false);
  expect(listed[0]!.output).toContain(`Fake Notes · ${NOTES} · would be "full"`);
  expect(listed[0]!.output).toContain(`Safari · ${SAFARI} · would be "read"`);
});

test("computer-access-per-app", async () => {
  // Nothing granted yet: refused, the helper never asked.
  const before = await turn(`cshot ${NOTES}`);
  expect(before[0]?.isError).toBe(true);
  expect(before[0]!.output).toContain("is not granted to this chat");

  const turnId = await sendRpc(P(), threadId, `cask ${NOTES},${SAFARI}`);
  const card = P().locator('[data-testid="approval-card"][data-computer="pending"]');
  await expect(card).toBeVisible({ timeout: UI_MS });
  await expect(card.locator(`[data-testid="computer-access-app"][data-app="${NOTES}"]`)).toHaveAttribute("data-tier", "full");
  await expect(card.locator(`[data-testid="computer-access-app"][data-app="${SAFARI}"]`)).toHaveAttribute("data-tier", "read");
  await expect(card.getByTestId("computer-access-reason")).toHaveText("Take a tour of the fixture app.");
  // No "Always" offer, whatever the mode.
  await expect(card.getByTestId("approval-approve-always")).toHaveCount(0);
  await card.locator(`[data-testid="computer-access-app"][data-app="${SAFARI}"]`).getByTestId("computer-access-toggle").click();
  await card.getByTestId("approval-approve").click();
  await waitTurnEnd(launched!.dataDir, threadId, turnId, TURN_MS);
  const asked = outcomes(turnId);
  expect(asked.map((o) => o.name)).toEqual([tool("computer_request_access")]);
  expect(asked[0]!.output).toContain(`${NOTES}: granted "full"`);
  expect(asked[0]!.output).toContain(`${SAFARI}: not granted`);

  const shot = await turn(`cshot ${NOTES}`);
  expect(shot[0]?.isError, shot[0]?.output).toBe(false);
  expect(shot[0]!.output).toContain('window 101: "Notes fixture"');
  const safari = await turn(`cshot ${SAFARI}`);
  expect(safari[0]?.isError).toBe(true);
});

test("computer-tiers-and-links", async () => {
  const granted = await askFor(SAFARI);
  expect(granted[0]!.output).toContain(`${SAFARI}: granted "read"`);
  const safariShot = await turn(`cshot ${SAFARI}`);
  expect(safariShot[0]?.isError, safariShot[0]?.output).toBe(false);
  const safariClick = await turn(`cclick ${SAFARI} 201 300 300`);
  expect(safariClick[0]?.isError).toBe(true);
  expect(safariClick[0]!.output).toContain("browser_open");

  const link = await turn(`cclick ${NOTES} 101 10 10`);
  expect(link[0]?.isError).toBe(true);
  expect(link[0]!.output).toContain("Links in other apps are never clicked");
  const click = await turn(`cclick ${NOTES} 101 300 300`);
  expect(click[0]?.isError, click[0]?.output).toBe(false);
  const typed = await turn(`ctype ${NOTES}`);
  expect(typed[0]?.isError, typed[0]?.output).toBe(false);
});

test("computer-settings-revoke-audit", async () => {
  await P().keyboard.press("Meta+Comma");
  const panel = P().locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await panel.locator('[data-testid="settings-tab"][data-tab="computer"]').click();
  const grants = panel.getByTestId("computer-grants");
  await expect(grants.locator(`[data-testid="computer-revoke"][data-app="${NOTES}"]`)).toBeVisible({ timeout: UI_MS });
  await expect(grants.locator(`[data-testid="computer-revoke"][data-app="${SAFARI}"]`)).toBeVisible();
  await expect(panel.getByTestId("computer-audit-row").first()).toBeVisible();
  await report.screenshot(P(), "computer-settings-revoke-audit", "settings");
  await grants.locator(`[data-testid="computer-revoke"][data-app="${NOTES}"]`).click();
  await expect(grants.locator(`[data-testid="computer-revoke"][data-app="${NOTES}"]`)).toHaveCount(0, { timeout: UI_MS });
  await P().keyboard.press("Escape");

  const after = await turn(`cshot ${NOTES}`);
  expect(after[0]?.isError).toBe(true);
  expect(after[0]!.output).toContain("is not granted to this chat");

  const lines = auditLines();
  const done = lines.filter((l) => l["ok"] === true).map((l) => `${String(l["bundleId"])}:${String(l["action"])}`);
  expect(done).toEqual(expect.arrayContaining([`${NOTES}:screenshot`, `${NOTES}:click`, `${NOTES}:type`, `${SAFARI}:screenshot`]));
  expect(lines.some((l) => l["bundleId"] === NOTES && l["action"] === "click" && l["ok"] === false), "the link click is audited as refused").toBe(true);
  expect(lines.every((l) => typeof l["at"] === "string" && l["threadId"] === threadId)).toBe(true);
  expect(JSON.stringify(lines)).not.toContain("hello from the fixture");
});

test("computer-stop-halts", async () => {
  await askFor(NOTES);
  const turnId = await sendRpc(P(), threadId, `cslow ${NOTES}`);
  // The first screenshot (window 999) never answers; Stop while it runs.
  await expect.poll(() => outcomes(turnId).length, { timeout: UI_MS }).toBeGreaterThan(0);
  const stoppedAt = Date.now();
  expect(await rawRpc(P(), "InterruptTurn", { threadId })).toMatchObject({ ok: true });
  await waitTurnEnd(launched!.dataDir, threadId, turnId, 15_000);
  expect(Date.now() - stoppedAt, "the turn ended at once").toBeLessThan(10_000);
  // The interrupted call may end without a stored result (the turn ends first); none succeeded.
  const calls = outcomes(turnId);
  expect(calls.filter((c) => !c.isError && c.output !== ""), "no call succeeded after Stop").toEqual([]);
  // The never-ending helper was killed by Stop (the server audits it as refused: "stopped").
  await expect
    .poll(() => auditLines().some((l) => l["action"] === "screenshot" && l["ok"] === false && l["detail"] === "stopped"), { timeout: UI_MS })
    .toBe(true);
  // The queued second screenshot did not reach the app.
  expect(auditLines().filter((l) => l["action"] === "screenshot" && l["ok"] === true && String(l["at"]) > new Date(stoppedAt).toISOString())).toEqual([]);
});

test("computer-permissions-belong-to-helper", async () => {
  // Never skipped (review): the probe is the device helper's own build (pnpm build:device-helper).
  expect(existsSync(TCC_PROBE), `${TCC_PROBE} is missing: run pnpm build:device-helper`).toBe(true);
  // Every way Aftermath's main could ask macOS for these permissions, counted from now on.
  await launched!.app.evaluate(({ systemPreferences, desktopCapturer }) => {
    const g = globalThis as unknown as { __tccAsks: string[] };
    g.__tccAsks = [];
    const spy = (target: Record<string, unknown>, name: string) => {
      const original = (target[name] as (...a: unknown[]) => unknown).bind(target);
      target[name] = (...args: unknown[]) => {
        g.__tccAsks.push(`${name}(${String(args[0])})`);
        return original(...args);
      };
    };
    spy(systemPreferences as unknown as Record<string, unknown>, "isTrustedAccessibilityClient");
    spy(systemPreferences as unknown as Record<string, unknown>, "askForMediaAccess");
    spy(desktopCapturer as unknown as Record<string, unknown>, "getSources");
  });
  const probe = async (): Promise<{ screenRecording: boolean; accessibility: boolean }> => {
    const calls = await turn(`ctcc ${TCC_PROBE}`);
    expect(calls[0]?.isError, calls[0]?.output).toBe(false);
    return JSON.parse(calls[0]!.output) as { screenRecording: boolean; accessibility: boolean };
  };
  await setSwitch(false);
  const before = await probe();

  // The owner turns it on in Settings: the computer-use helper is asked for its own permissions.
  await P().keyboard.press("Meta+Comma");
  const panel = P().locator('[data-testid="settings-panel"][data-state="ready"]');
  await expect(panel).toBeVisible({ timeout: UI_MS });
  await panel.locator('[data-testid="settings-tab"][data-tab="computer"]').click();
  await panel.getByTestId("computer-toggle").click();
  await expect(panel.getByTestId("computer-toggle")).toHaveAttribute("data-checked", "true", { timeout: UI_MS });
  await expect.poll(() => (existsSync(helperLog) ? readFileSync(helperLog, "utf8") : ""), { timeout: UI_MS }).toContain("request-permissions");
  await expect(panel.getByTestId("computer-missing-screen")).toHaveCount(0);
  await expect(panel.getByTestId("computer-missing-accessibility")).toHaveCount(0);
  await report.screenshot(P(), "computer-permissions-belong-to-helper", "settings-on");
  await P().keyboard.press("Escape");

  // Aftermath's main never asked macOS for anything.
  expect(await launched!.app.evaluate(() => (globalThis as unknown as { __tccAsks: string[] }).__tccAsks)).toEqual([]);
  // A child of Aftermath gained nothing from turning the feature on.
  expect(await probe()).toEqual(before);
});

test("computer-use-app-refuses-other-callers", async () => {
  // Never skipped (review): the proof needs the real app, built by `pnpm build:device-helper`.
  expect(existsSync(COMPUTER_USE_EXE), `${COMPUTER_USE_EXE} is missing: run pnpm build:device-helper`).toBe(true);
  // A path without spaces (the shell's word splitting), pointing at the real launcher.
  const link = join(root, "cu-launcher");
  rmSync(link, { force: true });
  symlinkSync(COMPUTER_USE_EXE, link);
  // Review round 5's path: a command the SERVER spawns (as for an MCP server from a repo's
  // .mcp.json) `exec`s the launcher, so the server is its parent, and points fd 3 at another of the
  // server's pipes. It must get no request: refused as "caller".
  const calls = await turn(`ccall ${link}`);
  expect(calls.map((c) => c.name), "the exec step ran").toEqual(["Bash"]);
  const output = calls[0]!.output;
  // The launcher itself ran and answered: a sandbox denial (it never ran) would prove nothing here.
  expect(output, "the launcher answered").not.toBe("");
  expect(output, "the launcher ran (not a sandbox denial)").not.toMatch(/Operation not permitted|Permission denied|No such file/);
  const last = output.split("\n").filter((l) => l.trim().startsWith("{")).at(-1) ?? "";
  expect(last, `the launcher's JSON answer (output: ${output})`).not.toBe("");
  // Refused before anything was read or done: no request came through the handshake.
  expect(JSON.parse(last), output).toMatchObject({ ok: false, error: "caller" });
  expect(output, "nothing was served").not.toContain('"ok":true');
});
