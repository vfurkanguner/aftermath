import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { AgentMark } from "./agent-mark";
import { AgentLogoMark } from "./agent-logo";
import { BRAND_LOGOS, logoFor, pluginLogoFor } from "./brand-logo-map";
import { BrandLogo, PluginLogo } from "./brand-logo";
import { SourceGlyph, SourceLogo } from "./source-logos";

/* UI v2: every agent, provider, tracker and plugin draws its real logo from one shared set. */

describe("logoFor", () => {
  test("agents and account kinds map to their providers' logos", () => {
    expect(logoFor("claude")).toBe("claude");
    expect(logoFor("codex")).toBe("openai");
    expect(logoFor("gemini")).toBe("gemini");
    expect(logoFor("antigravity")).toBe("antigravity");
    expect(logoFor(" Codex ")).toBe("openai");
  });

  test("trackers and services map to their own logos", () => {
    for (const id of ["jira", "linear", "github", "google", "apple", "slack", "figma", "sentry", "aftermath"]) expect(logoFor(id), id).toBe(id);
    expect(logoFor("atlassian")).toBe("jira");
    expect(logoFor("unknown-thing")).toBeNull();
  });
});

describe("pluginLogoFor", () => {
  test("a plugin for a brand gets that brand's logo", () => {
    expect(pluginLogoFor("github")).toBe("github");
    expect(pluginLogoFor("linear-mcp")).toBe("linear");
    expect(pluginLogoFor("figma-dev-mode")).toBe("figma");
    expect(pluginLogoFor("Slack")).toBe("slack");
    expect(pluginLogoFor("sentry@claude-plugins")).toBe("sentry");
  });

  test("a plugin of no known brand gets no brand logo (the neutral fallback)", () => {
    expect(pluginLogoFor("frontend-design")).toBeNull();
    expect(pluginLogoFor("slackware")).toBeNull();
    expect(pluginLogoFor("aftermath-tools")).toBeNull();
    expect(renderToStaticMarkup(<PluginLogo name="frontend-design" />)).toContain('data-brand-logo="plugin"');
    expect(renderToStaticMarkup(<PluginLogo name="github" />)).toContain('data-brand-logo="github"');
  });
});

describe("PluginLogo", () => {
  const icon = "data:image/png;base64,iVBORw0KGgo=";

  test("draws the plugin's own icon first, before its brand logo and the fallback", () => {
    for (const name of ["github", "frontend-design"]) {
      const html = renderToStaticMarkup(<PluginLogo name={name} icon={icon} />);
      expect(html, name).toContain('data-brand-logo="plugin-icon"');
      expect(html, name).toContain(`src="${icon}"`);
    }
  });

  test("with no icon, or one that is not an inline image, draws the brand logo, else the fallback", () => {
    for (const bad of [undefined, "", "https://example.com/icon.png", "data:text/html,<b>x</b>", "javascript:alert(1)"]) {
      expect(renderToStaticMarkup(<PluginLogo name="github" icon={bad} />), String(bad)).toContain('data-brand-logo="github"');
      const fallback = renderToStaticMarkup(<PluginLogo name="frontend-design" icon={bad} />);
      expect(fallback, String(bad)).toContain('data-brand-logo="plugin"');
      expect(fallback, String(bad)).not.toContain("<img");
    }
  });
});

describe("BrandLogo", () => {
  test("every logo draws, with no hard-coded colour", () => {
    for (const id of BRAND_LOGOS) {
      const html = renderToStaticMarkup(<BrandLogo id={id} />);
      expect(html, id).toContain(`data-brand-logo="${id}"`);
      expect(html, id).toMatch(/<(path|circle)/);
      expect(html, id).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
  });
});

describe("agent and source marks come from the shared set", () => {
  test("AgentMark draws each agent's real logo, never a generic icon", () => {
    for (const [kind, logo] of [
      ["claude", "claude"],
      ["codex", "openai"],
      ["antigravity", "antigravity"],
    ] as const) {
      const html = renderToStaticMarkup(<AgentMark kind={kind} />);
      expect(html, kind).toContain(`data-brand-logo="${logo}"`);
      expect(html, kind).not.toContain('data-icon="code"');
      expect(html, kind).not.toContain('data-icon="claude"');
    }
  });

  test("AgentLogoMark and the board sources use the shared set", () => {
    expect(renderToStaticMarkup(<AgentLogoMark agent="codex" />)).toContain('data-brand-logo="openai"');
    expect(renderToStaticMarkup(<SourceLogo source="jira" />)).toContain('data-brand-logo="jira"');
    expect(renderToStaticMarkup(<SourceGlyph source="linear" />)).toContain('data-brand-logo="linear"');
  });
});
