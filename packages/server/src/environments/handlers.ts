import { EnvironmentRpcs } from "@aftermath/contracts";
import { Context, Effect } from "effect";
import type { EnvironmentsService } from "./service.js";

/** The environments service, as the handlers find it. */
export class Environments extends Context.Service<Environments, EnvironmentsService>()("aftermath/Environments") {}

/**
 * Project environments (all `owner-remote`: the owner from this Mac or a signed-in device of theirs,
 * never a grantee). No handler logs a value; the service logs call names and counts only.
 */
export const environmentHandlersLayer = EnvironmentRpcs.toLayer(
  Effect.gen(function* () {
    const environments = yield* Environments;
    return {
      GetEnvironment: ({ projectId }) => environments.get(projectId),
      SetEnvironment: ({ projectId, ...change }) => environments.set(projectId, change),
      RunSetup: ({ projectId }) => environments.runSetup(projectId),
    };
  }),
);
