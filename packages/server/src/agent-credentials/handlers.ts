import { type AgentCredentialFailed, AgentCredentialRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { AgentCredentialsService } from "./service.js";

export interface AgentCredentialsByAccount {
  /** The host's (the default Claude account's). */
  readonly host: AgentCredentialsService;
  /** A Claude account's own; the default account's id, or none, is the host's. */
  readonly of: (accountId: string | undefined) => Effect.Effect<AgentCredentialsService, AgentCredentialFailed>;
}

/** The agent-credentials services, as the handlers find them. */
export class AgentCredentials extends Context.Service<AgentCredentials, AgentCredentialsByAccount>()("aftermath/AgentCredentials") {}

/** Agent account (all `owner-remote`). No handler logs a value; the service logs call names only. */
export const agentCredentialHandlersLayer = AgentCredentialRpcs.toLayer(
  Effect.gen(function* () {
    const { host, of } = yield* AgentCredentials;
    return {
      GetAgentCredential: ({ accountId }) => Effect.flatMap(of(accountId), (s) => s.get),
      SetAgentApiKey: ({ accountId, provider, fields }) => Effect.flatMap(of(accountId), (s) => s.setKey(provider, fields)),
      ClearAgentApiKey: ({ accountId }) => Effect.flatMap(of(accountId), (s) => s.clearKey),
      SetAgentAuthMethod: ({ accountId, method }) => Effect.flatMap(of(accountId), (s) => s.setMethod(method)),
      TestAgentApiKey: ({ accountId }) => Effect.flatMap(of(accountId), (s) => s.test),
      CheckAgentSignIn: ({ accountId }) => Effect.flatMap(of(accountId), (s) => s.checkSignIn),
      OpenAgentSignInTerminal: ({ action, cols, rows }) => host.openTerminal(action, { cols, rows }),
    };
  }),
);
