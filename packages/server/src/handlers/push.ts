import { PushNotADevice, PushRpcs } from "@aftermath/contracts";
import { Effect } from "effect";
import { Glances } from "../push/glances.js";
import { PushService } from "../push/push-service.js";
import { currentRemote } from "../remote/caller.js";
import { dbBoundary } from "./chat.js";

/**
 * iPhone push (spec §6, §8): a paired device's own registration and switches (`open`: the device
 * id is the signed caller's, never the payload's) and the owner's APNs key (`host-only`).
 */
export const pushHandlersLayer = PushRpcs.toLayer(
  Effect.gen(function* () {
    const push = yield* PushService;
    const glances = yield* Glances;
    /** The signed caller's device; this Mac's own window has none. */
    const device = Effect.flatMap(currentRemote, (remote) => (remote === undefined ? Effect.fail(new PushNotADevice()) : Effect.succeed(remote.deviceId)));
    return {
      RegisterPush: ({ token, env }) => device.pipe(Effect.flatMap((id) => push.register(id, token, env)), dbBoundary("RegisterPush")),
      UnregisterPush: () => device.pipe(Effect.flatMap((id) => push.unregister(id)), dbBoundary("UnregisterPush")),
      SetPushPrefs: ({ prefs }) => device.pipe(Effect.flatMap((id) => push.setPrefs(id, prefs)), dbBoundary("SetPushPrefs")),
      SetLiveActivity: (change) => device.pipe(Effect.flatMap((id) => push.setLive(id, change)), dbBoundary("SetLiveActivity")),
      ReadGlance: () =>
        Effect.flatMap(currentRemote, (remote) => (remote === undefined ? Effect.fail(new PushNotADevice()) : Effect.suspend(() => glances.read({ deviceId: remote.deviceId, accountId: remote.accountId, isOwner: remote.isOwner === true })))).pipe(
          dbBoundary("ReadGlance"),
        ),
      GetPushPrefs: () => device.pipe(Effect.flatMap((id) => push.prefs(id)), dbBoundary("GetPushPrefs")),
      SetApnsKey: ({ keyId, teamId, p8 }) => push.setKey(keyId, teamId, p8).pipe(dbBoundary("SetApnsKey")),
      ClearApnsKey: () => push.clearKey.pipe(dbBoundary("ClearApnsKey")),
      GetApnsStatus: () => push.status.pipe(dbBoundary("GetApnsStatus")),
    };
  }),
);
