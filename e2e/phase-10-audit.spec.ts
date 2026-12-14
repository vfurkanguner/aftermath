// Phase 10's UI/UX audit (Task 5 harness; pass 1 in Task 6, pass 2 in Task 10). The demo seed is
// walked screen by screen at three window sizes; every screen gets a PNG and the heuristic rules,
// and `manual-findings.json` is re-checked by machine. Findings go to
// `e2e/artifacts/phase-10/audit/findings.json` (stable ids) and `summary.json`; the test fails on
// any finding not in `e2e/fixtures/audit/accepted.json`.
//
// Safety: scratch homes only (`seedP10Home`), the scripted agent, phase 9's account-CLI stand-in,
// hidden windows. The fake `~/.claude.json` lives in the scratch home.
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import {
  AUDIT_CONSOLE_LOG,
  safeDetail,
  selfCheckManualKinds,
  AUDIT_SCREENS,
  AUDIT_VIEWPORTS,
  beginScreen,
  checkManual,
  findingId,
  focusGuardSkips,
  prepareMcpAccounts,
  prepareWorktreeChat,
  readAccepted,
  readManualFindings,
  resetScreen,
  runAudit,
  screenshotRel,
  startDemoLiveBadges,
  type AuditContext,
  type Finding,
} from "./helpers/audit";
import { seedDemoWorkspace } from "./helpers/demo-seed";
import { closeApp, disposeTracker, homeOf, launchTracked, newTracker, p10, setContentSize, setReducedMotion, sleep, type P10Env } from "./helpers/phase10";
import { writeArtifactJson } from "./helpers/report";

const { evidence, record, writeReport, artifactDir, screenshot } = p10;
const tr = newTracker();
const AUDIT_TEST_MS = 3_600_000;
const SETTLE_MS = 400;
const BOOT_READY_MS = 15_000;

// oxlint-disable-next-line no-empty-pattern
test.afterEach(async ({}, info) => {
  const last = tr.apps.at(-1);
  if (last && info.status !== "passed") await screenshot(last.page, info.title, "failure").catch(() => undefined);
  record(info.title, info.status ?? "unknown", info.duration);
  await disposeTracker(tr);
});
test.afterAll(() => writeReport());

/**
 * Review M4: `resetScreen` blurs before every screen, so the walk can no longer see boot focus;
 * this checks it once per app, before anything presses Tab. `launchTracked` has already waited for
 * `connected()`; this then waits for the workspace to render (`readyTestId`) and a settle, so focus
 * that lands after the connection or the first workspace emit is caught too. `activeElement`,
 * since a hidden window may never match `:focus-visible`.
 */
async function bootFocusOf(page: Page, readyTestId: string) {
  await expect(page.getByTestId(readyTestId).first()).toBeVisible({ timeout: BOOT_READY_MS });
  await sleep(SETTLE_MS);
  return page.evaluate(() => {
    const el = document.activeElement;
    const id = el?.getAttribute("data-testid");
    return {
      onBody: el === null || el === document.body,
      active: el === null ? null : `${el.tagName.toLowerCase()}${id ? `[data-testid=${id}]` : ""}`,
      focusVisible: document.querySelectorAll(":focus-visible").length,
    };
  });
}

function count<T>(items: readonly T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of items) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort());
}

test("ui-audit", async () => {
  test.setTimeout(AUDIT_TEST_MS);
  const t = "ui-audit";
  const auditDir = join(artifactDir, "audit");
  mkdirSync(auditDir, { recursive: true });
  // The demo app: boot once for the schema, seed, boot again, put the live badges and MCP states on.
  const h = homeOf(tr);
  const first = await launchTracked(tr, h);
  await closeApp(tr, { launched: first } as P10Env);
  const seed = seedDemoWorkspace(h.dataDir, h.home);
  const demo = await launchTracked(tr, h);
  // Boot focus on the seeded workspace, before the live badges or anything else touches the app.
  const demoBootFocus = await bootFocusOf(demo.page, "project-row");
  await startDemoLiveBadges(demo.page, seed);
  await prepareMcpAccounts(demo.page, seed, h.home, h.dataDir);
  await prepareWorktreeChat(demo.page, seed, h.dataDir);
  // The empty app: a fresh home with no projects.
  const empty = await launchTracked(tr, homeOf(tr));
  const emptyBootFocus = await bootFocusOf(empty.page, "projects-empty");
  const bootFocus = { empty: emptyBootFocus, demo: demoBootFocus };
  expect(bootFocus, "nothing is focused at launch").toEqual({
    empty: expect.objectContaining({ onBody: true, focusVisible: 0 }),
    demo: expect.objectContaining({ onBody: true, focusVisible: 0 }),
  });
  // Ruling P10-R19: every T6 check kind must fail its failing fixture and pass its passing one.
  const selfCheck = await selfCheckManualKinds(empty.page);
  expect(selfCheck, "manual check kinds misjudged their self-check fixtures").toEqual([]);
  const manual = readManualFindings();
  const findings: Finding[] = [];
  const reached: Record<string, boolean> = {};
  for (const vp of AUDIT_VIEWPORTS) {
    const sized: Record<string, boolean> = {};
    for (const [name, launched] of [["demo", demo], ["empty", empty]] as const) {
      try {
        await setContentSize(launched.app, launched.page, vp.width, vp.height);
        sized[name] = true;
      } catch {
        sized[name] = false;
      }
      await setReducedMotion(launched.page, true);
    }
    for (const screen of AUDIT_SCREENS) {
      if (screen.viewports !== undefined && !screen.viewports.includes(vp.name)) continue;
      const launched = screen.empty === true ? empty : demo;
      const page: Page = launched.page;
      const key = `${screen.name}--${vp.name}`;
      if (!sized[screen.empty === true ? "empty" : "demo"]) {
        // Preflight F33: a size the screen clamps is a finding, never a silent mis-sized PNG.
        findings.push({ id: findingId("viewport-size", screen.name, vp.name, "window"), rule: "viewport-size", severity: "major", screen: screen.name, viewport: vp.name, selector: "window", detail: `could not size the window to ${vp.width}×${vp.height}`, screenshot: screenshotRel(screen.name, vp.name) });
        reached[key] = false;
        continue;
      }
      const ctx: AuditContext = { page, app: launched.app, seed, dataDir: launched.dataDir, viewport: vp.name };
      await resetScreen(page);
      await beginScreen(page);
      try {
        await screen.reach(ctx);
        reached[key] = true;
      } catch (error) {
        reached[key] = false;
        // Review M7: a reason tag and a hash in findings.json; the raw message only in test-results/.
        const message = String(error).split("\n")[0] ?? "";
        const tag = /Timeout|timed out/i.test(message) ? "timeout" : /expect/i.test(message) ? "assertion" : "error";
        const hash = createHash("sha1").update(message).digest("hex").slice(0, 12);
        mkdirSync(dirname(AUDIT_CONSOLE_LOG), { recursive: true });
        appendFileSync(AUDIT_CONSOLE_LOG, `reach ${screen.name}--${vp.name}\t${hash}\t${safeDetail(message)}\n`);
        findings.push({ id: findingId("reach-failed", screen.name, vp.name, "screen"), rule: "reach-failed", severity: "major", screen: screen.name, viewport: vp.name, selector: "screen", detail: `${tag} (sha1 ${hash})`, screenshot: screenshotRel(screen.name, vp.name) });
      }
      await sleep(SETTLE_MS);
      await page.screenshot({ path: join(artifactDir, screenshotRel(screen.name, vp.name)) });
      if (reached[key]) findings.push(...(await runAudit(page, screen.name, vp.name)));
      // TEMP DIAG (not committed): name the clipped element and what sticks out of it.
      if (reached[key] && (screen.name.startsWith("board-menu") || screen.name.startsWith("editor-mist"))) {
        const diag = await page.evaluate(() => {
          const out: string[] = [];
          for (const el of Array.from(document.body.querySelectorAll<HTMLElement>("*"))) {
            const s = getComputedStyle(el);
            if (!(s.overflowX === "hidden" || s.overflowX === "clip") || el.clientWidth <= 1 || s.textOverflow === "ellipsis") continue;
            if (el.closest(".xterm, svg, [aria-hidden='true'], .sr-only")) continue;
            if (el.scrollWidth <= el.clientWidth + 2 || (el.textContent ?? "").trim() === "") continue;
            const r = el.getBoundingClientRect().right;
            const wide = Array.from(el.querySelectorAll<HTMLElement>("*")).filter((c) => c.getBoundingClientRect().right > r + 2).slice(0, 6).map((c) => `${c.tagName}.${String(c.className).slice(0, 160)}[tid=${c.getAttribute("data-testid")}]w${Math.round(c.getBoundingClientRect().width)}`);
            out.push(`EL ${el.tagName}.${String(el.className).slice(0, 200)} tid=${el.getAttribute("data-testid")} ${el.scrollWidth}>${el.clientWidth} PARENT ${String(el.parentElement?.className).slice(0, 120)} WIDE ${wide.join(" || ")}`);
          }
          return out;
        });
        findings.push({ id: `diag-${screen.name}-${vp.name}`, rule: "diag", severity: "major", screen: screen.name, viewport: vp.name, selector: "diag", detail: diag.join(" #### ") || "none", screenshot: screenshotRel(screen.name, vp.name) } as Finding);
      }
      for (const m of manual.filter((x) => x.screen === screen.name && (x.viewport === undefined || x.viewport === vp.name))) {
        const f = await checkManual(page, m, screen.name, vp.name);
        if (f !== null) findings.push(f);
      }
      // Round 2 (R1-M3): a cleanup that fails is a finding (leave-failed), never swallowed: a screen
      // left behind would distort every screen after it.
      try {
        await screen.leave?.(ctx);
      } catch (error) {
        const message = String(error).split("\n")[0] ?? "";
        const hash = createHash("sha1").update(message).digest("hex").slice(0, 12);
        mkdirSync(dirname(AUDIT_CONSOLE_LOG), { recursive: true });
        appendFileSync(AUDIT_CONSOLE_LOG, `leave ${screen.name}--${vp.name}\t${hash}\t${safeDetail(message)}\n`);
        findings.push({ id: findingId("leave-failed", screen.name, vp.name, "screen"), rule: "leave-failed", severity: "major", screen: screen.name, viewport: vp.name, selector: "screen", detail: `cleanup failed (sha1 ${hash})`, screenshot: screenshotRel(screen.name, vp.name) });
      }
    }
  }
  const unique = [...new Map(findings.map((f) => [f.id, f])).values()].sort((a, b) => a.id.localeCompare(b.id));
  writeArtifactJson(join(auditDir, "findings.json"), unique);
  const summary = {
    screens: AUDIT_SCREENS.length,
    viewports: AUDIT_VIEWPORTS.map((v) => v.name),
    total: unique.length,
    byRule: count(unique, (f) => f.rule),
    bySeverity: count(unique, (f) => f.severity),
    byScreen: count(unique, (f) => f.screen),
    reached,
  };
  writeArtifactJson(join(auditDir, "summary.json"), summary);
  const accepted = new Set(readAccepted().map((a) => a.id));
  const open = unique.filter((f) => !accepted.has(f.id));
  evidence(t, { bootFocus, total: unique.length, open: open.length, accepted: accepted.size, bySeverity: summary.bySeverity, manualEntries: manual.length, selfCheckProblems: selfCheck.length, focusGuardSkips: focusGuardSkips.count });
  expect(open.map((f) => `${f.severity} ${f.rule} ${f.screen}--${f.viewport} ${f.selector}: ${f.detail}`), "audit findings not in accepted.json").toEqual([]);
});
