import { AccessGuard, AftermathRpcs } from "@aftermath/contracts";
import { Effect, Layer } from "effect";
import { Headers } from "effect/http";
import { SqlClient } from "effect/sql";
import { expect, test } from "vite-plus/test";
import { DeviceService } from "../device/device-service.js";
import { AttachmentStore } from "../media/attachment-store.js";
import { TerminalService } from "../terminal/terminal-service.js";
import { accessGuardLayer } from "./access-guard.js";
import { Caller, remoteCallerOf } from "./caller.js";
import { RemoteAccessRegistry } from "./registry.js";
import { BACKGROUND_CALL, remotePresence } from "./remote-stats.js";

/* A managed host sleeps when nobody uses it: what a Mac's link asks by itself is not somebody. */

const stub = (service: unknown) => Layer.succeed(service as never, { register: () => Effect.void } as never);
const guardL = accessGuardLayer().pipe(
  Layer.provide([stub(SqlClient.SqlClient), stub(RemoteAccessRegistry), stub(TerminalService), stub(AttachmentStore), stub(DeviceService)] as never),
) as unknown as Layer.Layer<AccessGuard>;

/** How many calls count as a person's while the owner's Mac has this one open. */
const liveDuring = (headers: ReadonlyArray<readonly [string, string]>): Promise<number> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const guard = yield* AccessGuard;
      const rpc = AftermathRpcs.requests.get("GetAppInfo")!;
      let live = -1;
      const handler = Effect.sync(() => (live = remotePresence().liveCalls));
      const remote = { accountId: "me", deviceId: "mac", name: "Mac", isOwner: true };
      const call = guard(handler as never, { rpc, payload: {}, headers: Headers.fromInput(headers) } as never) as unknown as Effect.Effect<unknown>;
      yield* call.pipe(Effect.provideService(Caller, remoteCallerOf(remote as never)));
      return live;
    }).pipe(Effect.provide(guardL)),
  );

test("a link's own calls do not keep a cloud host awake; a person's do", async () => {
  expect(await liveDuring(BACKGROUND_CALL)).toBe(0);
  expect(remotePresence().lastCallAt).toBe(0);
  expect(await liveDuring([])).toBe(1);
  expect(remotePresence().lastCallAt).toBeGreaterThan(0);
});
