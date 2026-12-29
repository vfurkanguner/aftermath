import {
  APNS_ID_PATTERN,
  ApnsKeyInvalid,
  type ApnsStatus,
  IOS_BUNDLE_ID_DEFAULT,
  type LivePrefs,
  type PushEnv,
  type PushPrefs,
  PushUnavailable,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import {
  countRegistered,
  ownerPhoneNames,
  deleteRegistration,
  deleteRegistrationToken,
  type PushTarget,
  readPrefs,
  readRegistration,
  readTargets,
  upsertRegistration,
  writePrefs,
} from "../db/push.js";
import * as Live from "../db/push-live.js";
import * as settingsDb from "../db/settings.js";
import { appendAudit } from "../remote/audit.js";
import type { PushSend } from "../auth/account-client.js";
import { type ApnsAnswer, type ApnsKey, type ApnsRequest, type ApnsTransport, buildApnsRequest, buildLiveRequest, type LiveMessage, makeTokenCache, parseP8, type PushMessage } from "./apns.js";

/*
 * The push service (iPhone spec §6.1, §6.5): the owner's APNs key (sealed with the Keychain data key
 * in `settings` under `push.apnsKey`; no key → no pushes), each phone's registration and switches,
 * and delivery: one APNs request per live target, the device's push key opened only for the seal.
 * APNs `410` (or `BadDeviceToken`) deletes that registration. Each delivery appends a `push` audit
 * row with its kind and outcome only (never text, token or ids beyond the device's own).
 *
 * Two ways out (AFT-552). Signed in to an account (`relay` ready), a production registration's push
 * goes through the auth Worker (`/push/send`): it holds the one APNs key and signs; this Mac never
 * sees that key, and what it hands over is the same request (placeholder alert, sealed envelope).
 * Owner mode stays: with no account (a headless server), or for a sandbox registration, the owner's
 * own pasted key sends directly. A relay that cannot be reached falls back to that key when set.
 */

const KEY_SETTING = "push.apnsKey";
const log = (line: string) => Effect.sync(() => console.error(`[push] ${line}`));
/** APNs answers that mean the token will never work again. */
const TOKEN_GONE_STATUS = 410;
const TOKEN_GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

/** The auth Worker's push path (`AuthService.pushRelayReady` / `pushSend`). */
export interface PushRelay {
  /** True while this Mac holds an account's Worker token. */
  readonly ready: Effect.Effect<boolean>;
  /** One push; undefined when not signed in or the Worker did not answer. */
  readonly send: (push: PushSend) => Effect.Effect<ApnsAnswer | undefined>;
}

export interface PushServiceConfig {
  readonly sealer: Sealer | undefined;
  /** Push through the Worker when signed in (the default then); absent: owner mode only. */
  readonly relay?: PushRelay | undefined;
  readonly transport: ApnsTransport;
  /** `AFTERMATH_IOS_BUNDLE_ID` or the default. */
  readonly bundleId?: string | undefined;
  readonly now?: () => number;
}

export type DeliveryOutcome = "sent" | "token-gone" | "failed" | "no-key";

export interface PushServiceShape {
  readonly setKey: (keyId: string, teamId: string, p8: string) => Effect.Effect<void, ApnsKeyInvalid | PushUnavailable>;
  readonly clearKey: Effect.Effect<void>;
  readonly status: Effect.Effect<ApnsStatus>;
  readonly configured: Effect.Effect<boolean>;
  readonly register: (deviceId: string, token: string, env: PushEnv) => Effect.Effect<void>;
  readonly unregister: (deviceId: string) => Effect.Effect<void>;
  readonly setPrefs: (deviceId: string, prefs: PushPrefs) => Effect.Effect<void>;
  readonly prefs: (deviceId: string) => Effect.Effect<{ readonly prefs: PushPrefs; readonly registered: boolean; readonly configured: boolean; readonly live: LivePrefs }>;
  /** The phone's Live Activity: its tokens and what it wants on it. */
  readonly setLive: (deviceId: string, change: Live.LiveChange) => Effect.Effect<void>;
  readonly liveTargets: Effect.Effect<ReadonlyArray<Live.LiveTarget>>;
  /** A token that no longer works is forgotten. */
  readonly deliverLive: (target: Live.LiveTarget, token: string, message: LiveMessage) => Effect.Effect<DeliveryOutcome>;
  /** Live phones with a registration and a push key (a revoked device is never among them). */
  readonly targets: Effect.Effect<readonly PushTarget[]>;
  readonly deliver: (target: PushTarget, message: PushMessage) => Effect.Effect<DeliveryOutcome>;
}

export class PushService extends Context.Service<PushService, PushServiceShape>()("aftermath/PushService") {}

interface StoredKey {
  readonly keyId: string;
  readonly teamId: string;
  readonly p8Sealed: string;
}

export const pushServiceLayer = (config: PushServiceConfig) =>
  Layer.effect(
    PushService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) => Effect.provideService(effect, SqlClient.SqlClient, sql);
      const tokens = makeTokenCache(config.now);
      const bundleId = config.bundleId ?? IOS_BUNDLE_ID_DEFAULT;
      yield* Effect.addFinalizer(() => Effect.sync(() => config.transport.close()));

      /** The key in memory once opened (undefined: none, or it does not open with this data key). */
      let key: ApnsKey | undefined;
      let stored: StoredKey | undefined;
      const raw = Option.getOrUndefined(yield* withSql(settingsDb.get(KEY_SETTING)));
      if (raw !== undefined && raw !== "") {
        try {
          const parsed = JSON.parse(raw) as StoredKey;
          stored = parsed;
          if (config.sealer !== undefined) key = { keyId: parsed.keyId, teamId: parsed.teamId, p8: Buffer.from(config.sealer.open(parsed.p8Sealed)).toString("utf8") };
        } catch {
          yield* log("the stored APNs key does not open; set it again");
        }
      }

      const setKey: PushServiceShape["setKey"] = (keyId, teamId, p8) =>
        Effect.gen(function* () {
          const k = keyId.trim();
          const t = teamId.trim();
          if (!APNS_ID_PATTERN.test(k)) return yield* new ApnsKeyInvalid({ reason: "key-id" });
          if (!APNS_ID_PATTERN.test(t)) return yield* new ApnsKeyInvalid({ reason: "team-id" });
          try {
            parseP8(p8);
          } catch {
            return yield* new ApnsKeyInvalid({ reason: "p8" });
          }
          const sealer = config.sealer;
          if (sealer === undefined) return yield* new PushUnavailable();
          const next: StoredKey = { keyId: k, teamId: t, p8Sealed: sealer.seal(new Uint8Array(Buffer.from(p8.trim(), "utf8"))) };
          yield* withSql(settingsDb.set(KEY_SETTING, JSON.stringify(next)));
          stored = next;
          key = { keyId: k, teamId: t, p8: p8.trim() };
          tokens.clear();
          yield* log("APNs key set");
        });

      const clearKey = Effect.gen(function* () {
        yield* withSql(settingsDb.remove(KEY_SETTING));
        stored = undefined;
        key = undefined;
        tokens.clear();
        yield* log("APNs key removed");
      });

      // The Worker signs for the official app only: a fork's own topic needs its own key.
      const relay = config.relay !== undefined && bundleId === IOS_BUNDLE_ID_DEFAULT ? config.relay : undefined;
      const relayReady: Effect.Effect<boolean> = relay === undefined || config.sealer === undefined ? Effect.succeed(false) : relay.ready;
      const configured = Effect.map(relayReady, (ready) => ready || key !== undefined);

      const status: PushServiceShape["status"] = Effect.gen(function* () {
        const registered = yield* withSql(countRegistered);
        const phones = yield* withSql(ownerPhoneNames);
        const ready = yield* relayReady;
        // `configured`: the owner's key is set (Settings' key row); `relay`: signed in, pushes go through the account.
        return { configured: key !== undefined, keyId: stored?.keyId ?? null, teamId: stored?.teamId ?? null, bundleId, registered, phones, relay: ready };
      });

      type Sent = { readonly outcome: DeliveryOutcome; readonly gone: boolean };
      /** One request, through the account's Worker when it may go that way, else with the owner's key. */
      const sendTo = (
        target: { readonly deviceId: string; readonly env: PushEnv; readonly keySealed: string },
        hostId: string,
        make: (pushKey: Uint8Array) => ApnsRequest,
        /** The phone's own token, by which the Worker knows it; `live`: where the request goes instead. */
        relayed: { readonly token: string; readonly live?: string },
      ): Effect.Effect<Sent> =>
        Effect.gen(function* () {
          const k = key;
          const sealer = config.sealer;
          if (sealer === undefined) return { outcome: "no-key", gone: false } satisfies Sent;
          // The Worker sends to APNs production only: a sandbox (development build) registration needs the owner's key.
          const viaRelay = relay !== undefined && target.env === "production" && (yield* relayReady);
          if (!viaRelay && k === undefined) return { outcome: "no-key", gone: false } satisfies Sent;
          let pushKey: Uint8Array;
          try {
            pushKey = sealer.open(target.keySealed);
          } catch {
            yield* log("a device's push key does not open; skipped");
            return { outcome: "failed", gone: false } satisfies Sent;
          }
          const request = make(pushKey);
          let answer: ApnsAnswer | undefined;
          if (viaRelay) {
            const collapseId = request.headers["apns-collapse-id"];
            answer = yield* relay.send({
              hostId,
              ...relayed,
              priority: request.headers["apns-priority"] === "10" ? 10 : 5,
              ...(collapseId === undefined ? {} : { collapseId }),
              payload: request.body,
            });
            if (answer === undefined) yield* log(k === undefined ? "the account's push relay did not answer" : "the account's push relay did not answer; sent with the owner's key");
            else if (answer.relayRefused === true && k !== undefined) {
              // Owner mode stays whole: a phone never registered with the Worker (QR-paired, not signed
              // in, an older build) still gets the push through the owner's key.
              yield* log(`the account's push relay refused a push (${answer.status}); sent with the owner's key`);
              answer = undefined;
            }
          }
          let direct = false;
          if (answer === undefined) {
            if (k === undefined) return { outcome: "failed", gone: false } satisfies Sent;
            let provider: string;
            try {
              provider = tokens.get(k);
            } catch {
              yield* log("the APNs key cannot sign");
              return { outcome: "failed", gone: false } satisfies Sent;
            }
            direct = true;
            answer = yield* Effect.promise(() => config.transport.send(request, provider));
          }
          const gone = answer.status === TOKEN_GONE_STATUS || (answer.status === 400 && TOKEN_GONE_REASONS.has(answer.reason ?? ""));
          if (direct && answer.status === 403 && answer.reason === "ExpiredProviderToken") tokens.clear();
          const outcome: DeliveryOutcome = answer.status === 200 ? "sent" : gone ? "token-gone" : "failed";
          if (outcome === "failed") yield* log(`${direct ? "APNs" : "the push relay"} refused a push (${answer.status}${answer.reason === undefined ? "" : ` ${answer.reason}`})`);
          return { outcome, gone } satisfies Sent;
        });
      const undelivered = Effect.catchDefect(() => log("a push could not be delivered").pipe(Effect.as({ outcome: "failed", gone: false } as Sent)));

      const deliver: PushServiceShape["deliver"] = (target, message) =>
        Effect.gen(function* () {
          const { outcome, gone } = yield* sendTo(
            target,
            message.hostId,
            (pushKey) => buildApnsRequest({ deviceId: target.deviceId, token: target.token, env: target.env, key: pushKey }, message, bundleId),
            { token: target.token },
          );
          if (gone) yield* withSql(deleteRegistrationToken(target.deviceId, target.token));
          if (outcome !== "no-key") yield* withSql(appendAudit("push", target.accountId, target.deviceId, { kind: message.kind, count: 1, outcome }));
          return { outcome, gone };
        }).pipe(undelivered, Effect.map((sent) => sent.outcome));

      const deliverLive: PushServiceShape["deliverLive"] = (target, token, message) =>
        Effect.gen(function* () {
          const sent = yield* sendTo(
            target,
            message.glance.hostId,
            (pushKey) => buildLiveRequest({ deviceId: target.deviceId, token, env: target.env, key: pushKey }, message, bundleId),
            { token: target.deviceToken, live: token },
          );
          // An ended one's token is spent.
          if (sent.gone || (message.event === "end" && sent.outcome === "sent")) yield* withSql(Live.drop(target.deviceId, token));
          return sent;
        }).pipe(undelivered, Effect.map((sent) => sent.outcome));

      return {
        setKey,
        clearKey,
        status,
        configured,
        register: (deviceId, token, env) => withSql(upsertRegistration(deviceId, token, env)),
        unregister: (deviceId) => withSql(deleteRegistration(deviceId)),
        setPrefs: (deviceId, prefs) => withSql(writePrefs(deviceId, prefs)),
        prefs: (deviceId) =>
          Effect.gen(function* () {
            const prefs = yield* withSql(readPrefs(deviceId));
            const registration = yield* withSql(readRegistration(deviceId));
            // What reaches this phone: the owner's key, or the Worker (APNs production only).
            const reachable = key !== undefined || ((yield* relayReady) && registration?.env === "production");
            return { prefs, registered: registration !== undefined, configured: reachable, live: yield* withSql(Live.readLivePrefs(deviceId)) };
          }),
        targets: withSql(readTargets),
        deliver,
        setLive: (deviceId, change) => withSql(Live.change(deviceId, change)),
        liveTargets: withSql(Live.readLiveTargets),
        deliverLive,
      };
    }),
  );
