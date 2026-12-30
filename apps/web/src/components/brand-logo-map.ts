/*
 * Which real logo a thing gets (UI v2: real app logos, never a letter tile or a generic icon).
 * One map for every agent, AI provider, tracker, sign-in service and plugin, so the agent picker,
 * accounts, onboarding, sidebar, cards, import, Skills/Plugins and usage all draw the same mark. `BrandLogo` (brand-logo.tsx) draws them.
 */

/** Every logo the app ships. */
export const BRAND_LOGOS = [
  "aftermath",
  "claude",
  "openai",
  "gemini",
  "antigravity",
  "meta",
  "opencode",
  "copilot",
  "cursor",
  "grok",
  "kiro",
  "pi",
  "jira",
  "linear",
  "github",
  "gitlab",
  "bitbucket",
  "gitea",
  "forgejo",
  "codeberg",
  "google",
  "chrome",
  "apple",
  "slack",
  "figma",
  "sentry",
  "stripe",
  "snyk",
  "notion",
  "vercel",
  "cloudflare",
] as const;

export type BrandLogoId = (typeof BRAND_LOGOS)[number];

/** Each logo's name, for the labels beside it. */
export const BRAND_LOGO_NAME: Readonly<Record<BrandLogoId, string>> = {
  aftermath: "Aftermath",
  claude: "Claude",
  openai: "OpenAI",
  gemini: "Gemini",
  antigravity: "Antigravity",
  meta: "Meta",
  opencode: "OpenCode",
  copilot: "GitHub Copilot",
  cursor: "Cursor",
  grok: "Grok",
  kiro: "Kiro",
  pi: "Pi",
  jira: "Jira",
  linear: "Linear",
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
  gitea: "Gitea",
  forgejo: "Forgejo",
  codeberg: "Codeberg",
  google: "Google",
  chrome: "Google Chrome",
  apple: "Apple",
  slack: "Slack",
  figma: "Figma",
  sentry: "Sentry",
  stripe: "Stripe",
  snyk: "Snyk",
  notion: "Notion",
  vercel: "Vercel",
  cloudflare: "Cloudflare",
};

/** Other names the same logo goes by: agent ids, account kinds, provider and service names. */
const ALIASES: Readonly<Record<string, BrandLogoId>> = {
  codex: "openai",
  muse: "meta",
  "openai-codex": "openai",
  chatgpt: "openai",
  anthropic: "claude",
  "claude-code": "claude",
  "github-copilot": "copilot",
  "google-ai": "gemini",
  "gemini-cli": "gemini",
  atlassian: "jira",
  "google-chrome": "chrome",
};

const isBrandLogo = (s: string): s is BrandLogoId => (BRAND_LOGOS as ReadonlyArray<string>).includes(s);

/**
 * The logo for an agent, provider, tracker or service id ("codex" → openai, "jira" → jira), or
 * `null` when it has none of its own. Case and surrounding space do not matter.
 */
export const logoFor = (id: string): BrandLogoId | null => {
  const n = id.trim().toLowerCase();
  if (isBrandLogo(n)) return n;
  return ALIASES[n] ?? null;
};

/**
 * A plugin's logo from its name: the brand it is for ("github", "linear-mcp", "figma-dev-mode",
 * "sentry@marketplace"), or `null` for a plugin of no known brand (it gets the neutral fallback,
 * the same everywhere). Only a whole name or its first dash-separated word counts, so
 * "frontend-design" or "slackware" never borrow a brand's logo.
 */
export const pluginLogoFor = (name: string): BrandLogoId | null => {
  const n = name.trim().toLowerCase().split("@")[0] ?? "";
  const whole = logoFor(n);
  if (whole !== null && whole !== "aftermath") return whole;
  const first = n.split(/[-_\s]/)[0] ?? "";
  const lead = first === n ? null : logoFor(first);
  return lead === "aftermath" ? null : lead;
};
