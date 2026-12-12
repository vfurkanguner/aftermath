import type { AccountIdentity, AccountKind } from "@aftermath/contracts";

/*
 * UI 13: the agents an account can be for, and how each signs in. Adding Codex or Antigravity is
 * one entry here (and its account kind on the server), never a new layout: the Add account flow
 * and the account cards read this table.
 *
 * Every method signs in with the agent's OWN login in a terminal. Aftermath never asks for, reads
 * or keeps a password, token or key: the methods only say which option to pick in that login.
 */

export type ProviderId = AccountKind | "codex" | "antigravity";
export type SignInMethodId = "subscription" | "api-key";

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
  { id: "codex", label: "Codex", description: "OpenAI's Codex CLI", kind: null, methods: [] },
  { id: "antigravity", label: "Antigravity", description: "Google's Antigravity", kind: null, methods: [] },
];

export const COMING_SOON = "Coming soon";

/** How a signed-in account signs in, from what the agent reports (`auth status`). */
export const methodLabel = (identity: AccountIdentity | null): string | null => {
  const m = identity?.authMethod ?? null;
  if (m === null) return null;
  return m === "claude.ai" ? "Subscription" : m === "api_key" || m === "console" ? "API key" : m;
};
