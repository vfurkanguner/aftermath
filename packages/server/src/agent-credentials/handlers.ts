import { AgentCredentialRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { AgentCredentialsService } from "./service.js";

/** The agent-credentials service, as the handlers find it. */
export class AgentCredentials extends Context.Service<AgentCredentials, AgentCredentialsService>()("aftermath/AgentCredentials") {}

/** Agent account (all `owner-remote`). No handler logs a value; the service logs call names only. */
export const agentCredentialHandlersLayer = AgentCredentialRpcs.toLayer(
  Effect.gen(function* () {
    const credentials = yield* AgentCredentials;
    return {
      GetAgentCredential: () => credentials.get,
      SetAgentApiKey: ({ provider, fields }) => credentials.setKey(provider, fields),
      ClearAgentApiKey: () => credentials.clearKey,
      SetAgentAuthMethod: ({ method }) => credentials.setMethod(method),
      TestAgentApiKey: () => credentials.test,
      CheckAgentSignIn: () => credentials.checkSignIn,
      OpenAgentSignInTerminal: ({ action, cols, rows }) => credentials.openTerminal(action, { cols, rows }),
    };
  }),
);
