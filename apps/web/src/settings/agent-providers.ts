import { ACCOUNT_KIND_INFO, type AccountIdentity, type AccountKind, type MoreAgent } from "@aftermath/contracts";

/*
 * UI 13: the agents an account can be for, and how each signs in. Adding Codex or Antigravity is
 * one entry here (and its account kind on the server), never a new layout: the Add account flow
 * and the account cards read this table.
 *
 * An agent's own login opens in a terminal, and Aftermath never reads its credential files. A key is
 * typed in the sign-in dialog once, sealed with the data key and handed only to that agent.
 */

export type ProviderId = AccountKind | "codex" | "antigravity";
/** `code`: the agent's own login, finished with a code. */
export type SignInMethodId = "subscription" | "code" | "api-key" | "vertex";

export interface SignInMethod {
  readonly id: SignInMethodId;
  readonly label: string;
  /** What happens, in a line. */
  readonly hint: string;
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly description: string;
  /** The account kind it creates; `null` while the provider is still coming. */
  readonly kind: AccountKind | null;
  /** What to know before signing in, in place of "Stays on this Mac". */
  readonly note?: string;
  readonly methods: ReadonlyArray<SignInMethod>;
}

/** One of the further agents: its CLI's own login, and a code for a browser on another device. */
const more = (kind: MoreAgent, description: string, label: string, hint: string, code: boolean): AgentProvider => ({
  id: kind,
  label: ACCOUNT_KIND_INFO[kind].label,
  description,
  kind,
  note: `${ACCOUNT_KIND_INFO[kind].label}'s own permission rules come before Aftermath's approvals. It runs cards and reviews only with the sandbox on.`,
  methods: [
    { id: "subscription", label, hint },
    ...(code ? [{ id: "code" as const, label: `${label}, with a code`, hint: "For a server, or a browser on another device" }] : []),
  ],
});

export const AGENT_PROVIDERS: ReadonlyArray<AgentProvider> = [
  {
    id: "claude",
    label: "Claude",
    description: "Anthropic's Claude Code",
    kind: "claude",
    methods: [
      { id: "subscription", label: "Claude subscription", hint: "Opens Anthropic's sign-in in your browser" },
      { id: "api-key", label: "API key", hint: "Anthropic, Amazon Bedrock or Google Vertex AI" },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    description: "OpenAI's Codex",
    kind: "codex",
    methods: [
      { id: "subscription", label: "ChatGPT sign-in", hint: "Opens OpenAI's sign-in in your browser" },
      { id: "api-key", label: "API key", hint: "Billed to your OpenAI API account" },
    ],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    description: "Google's Antigravity",
    kind: "antigravity",
    // Its own rules come before Aftermath's approvals, which the owner should know before signing in.
    note: "Antigravity's own permission rules and MCP servers come before Aftermath's approvals. It runs cards and reviews only with the sandbox on.",
    methods: [
      { id: "subscription", label: "Google account", hint: "Opens Google's sign-in in your browser" },
      { id: "code", label: "Google account, with a code", hint: "For a server, or a browser on another device" },
      { id: "api-key", label: "Gemini API key", hint: "Billed to your Gemini API account" },
      { id: "vertex", label: "Vertex AI", hint: "A Google Cloud project and location" },
    ],
  },
  {
    id: "muse",
    label: "Muse",
    description: "Meta's Muse",
    kind: "muse",
    methods: [{ id: "subscription", label: "Meta account", hint: "Shows a code to approve in your browser" }],
  },
  more("opencode", "The open source agent, with any model", "OpenCode sign-in", "Pick a provider in the terminal", false),
  more("copilot", "GitHub's coding agent", "GitHub account", "Opens GitHub's sign-in in your browser", true),
  more("cursor", "Cursor's command line agent", "Cursor account", "Opens Cursor's sign-in in your browser", false),
  more("grok", "xAI's Grok Build", "Grok account", "Opens Grok's sign-in in your browser", true),
  more("kiro", "Amazon's Kiro", "Kiro account", "Opens Kiro's sign-in in your browser", true),
  {
    ...more("pi", "A small agent, with any model", "Pi sign-in", "Type /login in the terminal", false),
    note: "Pi never asks before it acts, so it runs only in Auto mode with the sandbox on, and it cannot run cards.",
  },
];

/** How a signed-in account signs in, from what the agent reports (`auth status`). */
export const methodLabel = (identity: AccountIdentity | null): string | null => {
  const m = identity?.authMethod ?? null;
  if (m === null) return null;
  return m === "claude.ai" ? "Subscription" : m === "api_key" || m === "console" ? "API key" : m;
};
