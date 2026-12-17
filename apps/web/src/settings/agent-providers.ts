import type { AccountIdentity, AccountKind } from "@aftermath/contracts";

/*
 * UI 13: the agents an account can be for, and how each signs in. Adding Codex or Antigravity is
 * one entry here (and its account kind on the server), never a new layout: the Add account flow
 * and the account cards read this table.
 *
 * Every method signs in with the agent's OWN login in a terminal, and Aftermath never reads an
 * agent's credential files. One exception keeps a secret: a Codex account's OpenAI API key, set on
 * its card, sealed with the data key and handed only to Codex (`SetAccountApiKey`); likewise an
 * Antigravity account's Gemini API key or Vertex AI project (`SetAntigravitySignIn`), handed only to agy.
 */

export type ProviderId = AccountKind | "codex" | "antigravity";
export type SignInMethodId = "subscription" | "api-key" | "vertex";

export interface SignInMethod {
  readonly id: SignInMethodId;
  readonly label: string;
  /** What it is and which option to pick in the agent's own login. */
  readonly hint: string;
}

export interface AgentProvider {
  readonly id: ProviderId;
  readonly label: string;
  readonly description: string;
  /** The account kind it creates; `null` while the provider is still coming. */
  readonly kind: AccountKind | null;
  readonly methods: ReadonlyArray<SignInMethod>;
}

export const AGENT_PROVIDERS: ReadonlyArray<AgentProvider> = [
  {
    id: "claude",
    label: "Claude",
    description: "Anthropic's Claude Code",
    kind: "claude",
    methods: [
      {
        id: "subscription",
        label: "Claude subscription",
        hint: "Pro, Max, Team or Enterprise. In Claude's login, choose your Claude account.",
      },
      {
        id: "api-key",
        label: "API key",
        hint: "Billed to an Anthropic Console account. In Claude's login, choose the Console account: Claude makes and keeps the key.",
      },
    ],
  },
  {
    id: "codex",
    label: "Codex",
    description: "OpenAI's Codex CLI",
    kind: "codex",
    methods: [
      {
        id: "subscription",
        label: "ChatGPT sign-in",
        hint: "Plus, Pro, Business or Enterprise. In Codex's login, sign in with ChatGPT: in the browser, or with a device code on another device.",
      },
      {
        id: "api-key",
        label: "OpenAI API key",
        hint: "Billed to an OpenAI API account. Set the key on this account's card after adding it: Aftermath keeps it sealed and hands it only to Codex.",
      },
    ],
  },
  {
    id: "muse",
    label: "Muse",
    description: "Meta's Muse CLI",
    kind: "muse",
    methods: [
      {
        id: "subscription",
        label: "Meta account",
        hint: "Sign in with your Meta account: Muse's own login shows a code to approve in your browser.",
      },
    ],
  },
  {
    id: "antigravity",
    label: "Antigravity",
    description: "Google's Antigravity CLI (agy)",
    kind: "antigravity",
    methods: [
      {
        id: "subscription",
        label: "Google account",
        hint: "Free, Google AI Pro or Ultra, or Gemini Enterprise. Antigravity's own login opens Google in the browser; on a remote server, sign in with a code from Google's page.",
      },
      {
        id: "api-key",
        label: "Gemini API key",
        hint: "Billed to a Gemini API account. Set the key on this account's card after adding it: Aftermath keeps it sealed and hands it only to Antigravity.",
      },
      {
        id: "vertex",
        label: "Vertex AI",
        hint: "Gemini Enterprise Agent Platform: a Google Cloud project and location, with Application Default Credentials or a key. Set them on this account's card after adding it.",
      },
    ],
  },
];

export const COMING_SOON = "Coming soon";

/** How a signed-in account signs in, from what the agent reports (`auth status`). */
export const methodLabel = (identity: AccountIdentity | null): string | null => {
  const m = identity?.authMethod ?? null;
  if (m === null) return null;
  return m === "claude.ai" ? "Subscription" : m === "api_key" || m === "console" ? "API key" : m;
};
