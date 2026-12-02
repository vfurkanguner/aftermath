import { accessTableProblem } from "@aftermath/contracts";
import { Context, Effect, Layer, type Scope } from "effect";
import type { Rpc, RpcGroup } from "effect/rpc";
import type { SqlClient } from "effect/sql";
import { ServerStartError } from "../config.js";
import type { DeviceService } from "../device/device-service.js";
import type { AttachmentStore } from "../media/attachment-store.js";
import type { TerminalService } from "../terminal/terminal-service.js";
import { type AccessGuardOptions, accessGuardLayer } from "./access-guard.js";
import { accessHandlersLayer } from "./access-handlers.js";
import { type AccessFilterOptions, applyAccessFilters } from "./filters.js";
import { RemoteAccessRegistry, remoteAccessRegistryLayer } from "./registry.js";

/*
 * The access table's wiring into the server (remote-access spec, "Access table"), kept here so
 * `http.ts` only calls it:
 *
 * - `checkAccessTable`: the boot check — the served group's tags and `REMOTE_ACCESS` must match
 *   exactly, else `ServerStartError("access-table: …")` (the dev-only
 *   `AFTERMATH_TEST_DROP_ACCESS_TAG` removes one entry first);
 * - `buildAccess`: the registry (one per server, shared by the loopback and LAN apps), the guard
 *   middleware and the access group's handlers;
 * - `withAccessFilters`: the served handlers with every `filtered` tag narrowed for non-owners.
 */

export const ACCESS_TABLE_ERROR_PREFIX = "access-table:";

export const checkAccessTable = (served: Iterable<string>, drop: string | undefined): Effect.Effect<void, ServerStartError> =>
  Effect.suspend(() => {
    const problem = accessTableProblem(served, undefined, drop);
    return problem === null ? Effect.void : Effect.fail(new ServerStartError({ message: `${ACCESS_TABLE_ERROR_PREFIX} ${problem}` }));
  });

/** The tags a group serves. */
export const tagsOf = <R extends Rpc.Any>(group: RpcGroup.RpcGroup<R>): Iterable<string> => group.requests.keys();

type AccessDeps = SqlClient.SqlClient | TerminalService | AttachmentStore | DeviceService;

/** The registry, built once into the server's context. */
export const accessRegistryLayer = remoteAccessRegistryLayer;

/** The guard and the access handlers, over a built registry and the services they read. */
export const accessLayers = (registry: Context.Context<RemoteAccessRegistry>, options: AccessGuardOptions = {}) => ({
  guard: accessGuardLayer(options).pipe(Layer.provide(Layer.succeedContext(registry))) as Layer.Layer<
    Layer.Success<ReturnType<typeof accessGuardLayer>>,
    never,
    AccessDeps
  >,
  handlers: accessHandlersLayer.pipe(Layer.provide(Layer.succeedContext(registry))),
});

/** `handlers` with every `filtered` tag of `group` narrowed for non-owners. */
export const withAccessFilters = <R extends Rpc.Any, A, E, RIn>(
  group: RpcGroup.RpcGroup<R>,
  handlers: Layer.Layer<A, E, RIn>,
  registry: Context.Context<RemoteAccessRegistry>,
  options: AccessFilterOptions = {},
): Layer.Layer<A, E | ServerStartError, Exclude<RIn, Scope.Scope> | SqlClient.SqlClient> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const built = yield* Layer.build(handlers);
      return (yield* applyAccessFilters(group, built as Context.Context<never>, options).pipe(
        Effect.provideService(RemoteAccessRegistry, Context.get(registry, RemoteAccessRegistry)),
      )) as Context.Context<A>;
    }),
  );

