import { DETECTABLE_AGENTS } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { AGENT_LOGO, AgentLogoMark } from "./agent-logo";
import { AgentMark } from "./agent-mark";

/*
 * Every agent shows its maker's real logo (UI v2 Settings › Accounts, design sync 2026-12-14):
 * Claude its own, Codex OpenAI's, and Google's agents (Antigravity, Gemini CLI) the Google AI
 * mark in its gradient. Never a letter tile or a generic icon.
 */

test("each agent maps to its maker's logo", () => {
  expect(AGENT_LOGO).toEqual({ claude: "claude", codex: "openai", gemini: "google-ai", antigravity: "google-ai" });
  for (const agent of DETECTABLE_AGENTS) expect(AGENT_LOGO[agent]).toBeDefined();
});

test("the Google AI mark fills with its own gradient, from the brand tokens", () => {
  const html = renderToStaticMarkup(<AgentLogoMark agent="antigravity" size="md" />);
  expect(html).toContain('data-logo="google-ai"');
  expect(html).toContain("size-icon-md");
  const id = /<linearGradient id="([^"]+)"/.exec(html)?.[1];
  expect(id).toMatch(/^[\w-]+$/);
  expect(html).toContain(`fill="url(#${id})"`);
  for (const stop of ["from", "via", "to"]) expect(html).toContain(`var(--brand-google-ai-${stop})`);
});

test("two Google AI marks on one page keep their own gradients", () => {
  const html = renderToStaticMarkup(
    <>
      <AgentLogoMark agent="antigravity" />
      <AgentLogoMark agent="gemini" />
    </>,
  );
  const ids = [...html.matchAll(/<linearGradient id="([^"]+)"/g)].map((m) => m[1]);
  expect(ids).toHaveLength(2);
  expect(new Set(ids).size).toBe(2);
});

test("Claude and OpenAI draw in their tokens' colour, without a gradient", () => {
  const claude = renderToStaticMarkup(<AgentLogoMark agent="claude" />);
  expect(claude).toContain('data-logo="claude"');
  expect(claude).toContain("text-brand-claude");
  expect(claude).not.toContain("linearGradient");
  const codex = renderToStaticMarkup(<AgentLogoMark agent="codex" />);
  expect(codex).toContain('data-logo="openai"');
  expect(codex).toContain('fill="currentColor"');
});

test("the agent chip (picker, cards) shows the real logo, not a generic icon", () => {
  expect(renderToStaticMarkup(<AgentMark kind="antigravity" />)).toContain('data-logo="google-ai"');
  expect(renderToStaticMarkup(<AgentMark kind="codex" />)).toContain('data-logo="openai"');
});
