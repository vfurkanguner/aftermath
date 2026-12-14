import { expect, type Locator } from "@playwright/test";

/*
 * Settings › Accounts shows every agent's real logo (UI v2 design sync 2026-12-14,
 * docs/design/ui-v2/SettingsModal.dc.html): Claude its own mark, Codex OpenAI's, and Antigravity
 * the Google AI mark (ui.css `.logo-gemini`) in its blue-to-violet gradient. Never a letter tile
 * or a generic icon. The logos come from the shared set (apps/web/src/components/brand-logo.tsx),
 * which names each drawing `data-brand-logo`.
 */

const UI_MS = 10_000;

/** The logo each agent draws (`data-brand-logo`). */
export const AGENT_BRAND_LOGO = { claude: "claude", codex: "openai", antigravity: "antigravity" } as const;

/** The Google AI mark's path, as the design draws it (docs/design/ui-v2/ui.css `.logo-gemini`). */
export const GOOGLE_AI_MARK_PATH =
  "M12 24A14.304 14.304 0 0 0 0 12 14.304 14.304 0 0 0 12 0a14.305 14.305 0 0 0 12 12 14.305 14.305 0 0 0-12 12";

/** The mark's gradient stops (`--brand-gemini-1..3`: #1c7dff, #4c8df6, #a07ad8), the same in every theme. */
export const GOOGLE_AI_MARK_STOPS = ["rgb(28, 125, 255)", "rgb(76, 141, 246)", "rgb(160, 122, 216)"] as const;

/** The account kinds' names as a row's second line says them (`ACCOUNT_KIND_INFO`). */
const KIND_BY_LABEL: Readonly<Record<string, keyof typeof AGENT_BRAND_LOGO>> = {
  Claude: "claude",
  Codex: "codex",
  Antigravity: "antigravity",
};

/** The Antigravity logo inside `scope` is the Google AI mark, filled with its gradient in brand colours. */
export async function expectGoogleAiMark(scope: Locator, what: string): Promise<void> {
  const logo = scope.locator('svg[data-brand-logo="antigravity"]').first();
  await expect(logo, `${what}: the Antigravity logo`).toBeVisible({ timeout: UI_MS });
  await expect(logo.locator("path").first(), `${what}: the Google AI mark, not another glyph`).toHaveAttribute("d", GOOGLE_AI_MARK_PATH);
  const painted = await logo.evaluate((svg) => {
    const path = svg.querySelector("path");
    const fill = path?.getAttribute("fill") ?? "";
    const id = /^url\(#([\w-]+)\)$/.exec(fill)?.[1];
    const gradient = id === undefined ? null : svg.ownerDocument.getElementById(id);
    return {
      fill,
      inSameSvg: gradient !== null && svg.contains(gradient),
      stops: gradient === null ? [] : [...gradient.querySelectorAll("stop")].map((s) => getComputedStyle(s).stopColor),
    };
  });
  expect(painted.fill, `${what}: the mark fills with a gradient`).toMatch(/^url\(#[\w-]+\)$/);
  expect(painted.inSameSvg, `${what}: its gradient is its own`).toBe(true);
  expect(painted.stops, `${what}: the Google AI blue-to-violet`).toEqual([...GOOGLE_AI_MARK_STOPS]);
}

/**
 * The open Settings › Accounts tab (`panel`, the settings panel) shows each agent's real logo: in
 * the Agents list (Claude, Codex, Antigravity) and on every agent account's row.
 */
export async function expectAgentLogos(panel: Locator, theme: string): Promise<void> {
  const agents = panel.getByTestId("settings-agents");
  await agents.scrollIntoViewIfNeeded();
  for (const [agent, logo] of Object.entries(AGENT_BRAND_LOGO)) {
    const row = agents.locator(`[data-testid="settings-agent"][data-agent="${agent}"]`);
    await expect(row.locator(`svg[data-brand-logo="${logo}"]`), `${theme}: the Agents list's ${agent} logo`).toBeVisible({ timeout: UI_MS });
    // A real logo only: no letter tile, no generic icon.
    await expect(row.locator('[data-icon="code"]'), `${theme}: ${agent} has no generic icon`).toHaveCount(0);
  }
  await expectGoogleAiMark(agents.locator('[data-testid="settings-agent"][data-agent="antigravity"]'), `${theme} Agents list`);

  // Every agent account's row leads its second line with its agent's logo.
  const kinds = panel.locator('[data-testid^="account-kind-"]');
  const count = await kinds.count();
  for (let i = 0; i < count; i++) {
    const kindEl = kinds.nth(i);
    const id = (await kindEl.getAttribute("data-testid"))!.slice("account-kind-".length);
    const label = ((await kindEl.textContent()) ?? "").trim();
    const kind = KIND_BY_LABEL[label];
    expect(kind, `${theme}: account ${id}'s agent "${label}" is a known agent`).toBeDefined();
    const row = panel.getByTestId(`account-row-${id}`);
    await row.scrollIntoViewIfNeeded();
    await expect(row.locator(`svg[data-brand-logo="${AGENT_BRAND_LOGO[kind!]}"]`).first(), `${theme}: account ${id} (${label}) shows its logo`).toBeVisible({
      timeout: UI_MS,
    });
    if (kind === "antigravity") await expectGoogleAiMark(row, `${theme} account ${id}`);
  }
}

/** Scrolls the settings panel's content back to the top (after `expectAgentLogos` scrolled it), so a screenshot sees the tab as it opens. */
export async function scrollSettingsToTop(panel: Locator): Promise<void> {
  await panel.evaluate((root) => {
    for (const el of [root, ...root.querySelectorAll("*")]) if (el.scrollTop > 0) el.scrollTop = 0;
  });
}
