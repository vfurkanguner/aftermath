import { DETECTABLE_AGENTS } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { AgentLogoMark, agentLogoId } from "./agent-logo";
import { AgentMark } from "./agent-mark";

/*
 * Every agent shows its maker's real logo (UI v2 Settings › Accounts, design sync 2026-12-14):
 * Claude its own, Codex OpenAI's, Google's agents (Antigravity, Gemini CLI) the Google AI
 * mark in its blue-to-violet gradient (ui.css `.logo-gemini`), and Muse Meta's mark.
 * Never a letter tile or a generic icon.
 */

/** The path of the Google AI mark (the design's `.logo-gemini`). */
const GOOGLE_AI_MARK = "M12 24A14.304 14.304 0 0 0 0 12 14.304 14.304 0 0 0 12 0a14.305 14.305 0 0 0 12 12 14.305 14.305 0 0 0-12 12";

const pathOf = (html: string): string | undefined => /<path[^>]* d="([^"]+)"/.exec(html)?.[1];

test("each agent maps to its maker's logo", () => {
  expect(Object.fromEntries(DETECTABLE_AGENTS.map((a) => [a, agentLogoId(a)]))).toEqual({
    claude: "claude",
    codex: "openai",
    gemini: "gemini",
    antigravity: "antigravity",
    muse: "meta",
    opencode: "opencode",
    copilot: "copilot",
    cursor: "cursor",
    grok: "grok",
    kiro: "kiro",
    pi: "pi",
  });
});

test("Antigravity wears the Google AI mark, in its gradient from the brand tokens", () => {
  const html = renderToStaticMarkup(<AgentLogoMark agent="antigravity" size="md" />);
  expect(html).toContain('data-brand-logo="antigravity"');
  expect(html).toContain("size-icon-md");
  expect(pathOf(html)).toBe(GOOGLE_AI_MARK);
  const id = /<linearGradient id="([^"]+)"/.exec(html)?.[1];
  expect(id).toMatch(/^[\w-]+$/);
  expect(html).toContain(`fill="url(#${id})"`);
  for (const n of [1, 2, 3]) expect(html).toContain(`var(--brand-gemini-${n})`);
  expect(html).not.toContain("brand-google-red");
});

test("Gemini CLI and Antigravity draw the same mark, each with its own gradient", () => {
  const html = renderToStaticMarkup(
    <>
      <AgentLogoMark agent="antigravity" />
      <AgentLogoMark agent="gemini" />
    </>,
  );
  const ids = [...html.matchAll(/<linearGradient id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
  expect([...html.matchAll(/<path[^>]* d="([^"]+)"/g)].map((m) => m[1])).toEqual([GOOGLE_AI_MARK, GOOGLE_AI_MARK]);
});

test("the agent chip (picker, cards) shows the Google AI mark for Antigravity", () => {
  expect(pathOf(renderToStaticMarkup(<AgentMark kind="antigravity" />))).toBe(GOOGLE_AI_MARK);
});

test("Muse wears Meta's mark, never Claude's or a generic icon", () => {
  expect(agentLogoId("muse")).toBe("meta");
  for (const html of [renderToStaticMarkup(<AgentLogoMark agent="muse" size="md" />), renderToStaticMarkup(<AgentMark kind="muse" />)]) {
    expect(html).toContain('data-brand-logo="meta"');
    expect(html).not.toContain('data-brand-logo="claude"');
    expect(html).not.toContain('data-icon="code"');
  }
});
