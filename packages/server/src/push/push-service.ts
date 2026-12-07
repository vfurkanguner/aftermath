import {
  APNS_ID_PATTERN,
  ApnsKeyInvalid,
  type ApnsStatus,
  IOS_BUNDLE_ID_DEFAULT,
  type PushEnv,
  type PushPrefs,
  PushUnavailable,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import type { Sealer } from "../auth/sealed.js";
import {
  countRegistered,
  deleteRegistration,
  deleteRegistrationToken,
  type PushTarget,
  readPrefs,
  readRegistration,
  readTargets,
  upsertRegistration,
  writePrefs,
} from "../db/push.js";
import * as settingsDb from "../db/settings.js";
import { appendAudit } from "../remote/audit.js";
import { type ApnsKey, type ApnsTransport, buildApnsRequest, makeTokenCache, parseP8, type PushMessage } from "./apns.js";

/*
 * The push service (iPhone spec §6.1, §6.5): the owner's APNs key (sealed with the Keychain data key
 * in `settings` under `push.apnsKey`; no key → no pushes), each phone's registration and switches,
 * and delivery: one APNs request per live target, the device's push key opened only for the seal.
 * APNs `410` (or `BadDeviceToken`) deletes that registration. Each delivery appends a `push` audit
 * row with its kind and outcome only (never text, token or ids beyond the device's own).
 */

const KEY_SETTING = "push.apnsKey";
const log = (line: string) => Effect.sync(() => console.error(`[push] ${line}`));
/** APNs answers that mean the token will never work again. */
const TOKEN_GONE_STATUS = 410;
const TOKEN_GONE_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

export interface PushServiceConfig {
  readonly sealer: Sealer | undefined;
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
  readonly prefs: (deviceId: string) => Effect.Effect<{ readonly prefs: PushPrefs; readonly registered: boolean; readonly configured: boolean }>;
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

      const configured = Effect.sync(() => key !== undefined);

      const status: PushServiceShape["status"] = Effect.gen(function* () {
        const registered = yield* withSql(countRegistered);
        return { configured: key !== undefined, keyId: stored?.keyId ?? null, teamId: stored?.teamId ?? null, bundleId, registered };
      });

      const deliver: PushServiceShape["deliver"] = (target, message) =>
        Effect.gen(function* () {
          const k = key;
          const sealer = config.sealer;
          if (k === undefined || sealer === undefined) return "no-key" as const;
          let pushKey: Uint8Array;
          try {
            pushKey = sealer.open(target.keySealed);
          } catch {
            yield* log("a device's push key does not open; skipped");
            return "failed" as const;
          }
          const request = buildApnsRequest({ deviceId: target.deviceId, token: target.token, env: target.env, key: pushKey }, message, bundleId);
          let provider: string;
          try {
            provider = tokens.get(k);
          } catch {
            yield* log("the APNs key cannot sign");
            return "failed" as const;
          }
          const answer = yield* Effect.promise(() => config.transport.send(request, provider));
          const gone = answer.status === TOKEN_GONE_STATUS || (answer.status === 400 && TOKEN_GONE_REASONS.has(answer.reason ?? ""));
          const outcome: DeliveryOutcome = answer.status === 200 ? "sent" : gone ? "token-gone" : "failed";
          if (gone) yield* withSql(deleteRegistrationToken(target.deviceId, target.token));
          if (answer.status === 403 && answer.reason === "ExpiredProviderToken") tokens.clear();
          if (outcome === "failed") yield* log(`APNs refused a push (${answer.status}${answer.reason === undefined ? "" : ` ${answer.reason}`})`);
          yield* withSql(appendAudit("push", target.accountId, target.deviceId, { kind: message.kind, count: 1, outcome }));
          return outcome;
        }).pipe(Effect.catchDefect(() => log("a push could not be delivered").pipe(Effect.as("failed" as const))));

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
            return { prefs, registered: registration !== undefined, configured: key !== undefined };
          }),
        targets: withSql(readTargets),
        deliver,
      };
    }),
  );
