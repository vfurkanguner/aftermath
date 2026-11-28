import {
  type AppSettings,
  NOTIFY_DEFAULTS,
  NOTIFY_SETTINGS_KEY,
  NotifySettings,
  SANDBOX_DEFAULTS,
  SANDBOX_SETTINGS_KEY,
  type SandboxPathIssue,
  SandboxPrefs,
  SettingsInvalid,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, Schema, Semaphore, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";

/*
 * App settings (phase 9): notifications and the owner's extra sandbox write paths, stored as JSON
 * under `notify` and `sandbox` in the phase-6 `settings` table (one row each, upserted). Read once
 * at boot and kept in memory: a turn or a notification never reads the disk. Writes are
 * serialised, so racing updates apply one after another and the last one wins whole.
 */

/** Validates one extra write path (T3's `validateExtraWritePath` bound to the account config dirs). */
export type ValidatePath = (path: string) => "ok" | SandboxPathIssue;

export interface SettingsPatch {
  readonly notify?: NotifySettings;
  readonly sandbox?: SandboxPrefs;
}

export interface SettingsServiceShape {
  /** The current settings, from memory. */
  readonly get: () => AppSettings;
  /** Each given section replaces the stored one whole; the first bad sandbox path is reported by index. */
  readonly update: (patch: SettingsPatch) => Effect.Effect<AppSettings, SettingsInvalid>;
  /** The current settings on subscribe, then every change. */
  readonly changes: Stream.Stream<AppSettings>;
}

/** DB failures surface as defects; the RPC layer maps them. */
export class SettingsService extends Context.Service<SettingsService, SettingsServiceShape>()(
  "aftermath/SettingsService",
) {}

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const decodeNotify = Schema.decodeUnknownOption(Schema.fromJsonString(NotifySettings));
const decodeSandbox = Schema.decodeUnknownOption(Schema.fromJsonString(SandboxPrefs));
const encodeJson = (value: unknown) => JSON.stringify(value);

/** The first refused path, or none. Duplicates are exact-string (every accepted path is normalised). */
export const firstInvalidPath = (
  paths: ReadonlyArray<string>,
  validatePath: ValidatePath,
): SettingsInvalid | undefined => {
  const seen = new Set<string>();
  for (const [index, path] of paths.entries()) {
    const verdict = validatePath(path);
    if (verdict !== "ok") return new SettingsInvalid({ reason: verdict, index });
    if (seen.has(path)) return new SettingsInvalid({ reason: "duplicate", index });
    seen.add(path);
  }
  return undefined;
};

export const settingsServiceLayer = (validatePath: ValidatePath) =>
  Layer.effect(
    SettingsService,
    Effect.gen(function* () {
      const db = yield* Effect.context<SqlClient.SqlClient>();
      const withDb = Effect.provideContext(db);

      /** A stored section, or its default when absent or unreadable (logged by tag only). */
      const load = <A>(key: string, decode: (raw: string) => Option.Option<A>, fallback: A) =>
        Effect.gen(function* () {
          const raw = yield* Settings.get(key).pipe(withDb);
          if (Option.isNone(raw)) return fallback;
          const decoded = decode(raw.value);
          if (Option.isSome(decoded)) return decoded.value;
          yield* log(`settings: stored ${key} unreadable, using defaults`);
          return fallback;
        });

      const initial: AppSettings = {
        notify: yield* load(NOTIFY_SETTINGS_KEY, decodeNotify, NOTIFY_DEFAULTS),
        sandbox: yield* load(SANDBOX_SETTINGS_KEY, decodeSandbox, SANDBOX_DEFAULTS),
      };
      const ref = yield* SubscriptionRef.make(initial);
      const writes = yield* Semaphore.make(1);

      const update: SettingsServiceShape["update"] = (patch) =>
        Semaphore.withPermit(
          writes,
          Effect.gen(function* () {
            if (patch.sandbox !== undefined) {
              const invalid = firstInvalidPath(patch.sandbox.extraWritePaths, validatePath);
              if (invalid !== undefined) return yield* Effect.fail(invalid);
            }
            const current = SubscriptionRef.getUnsafe(ref);
            const next: AppSettings = {
              notify: patch.notify ?? current.notify,
              sandbox: patch.sandbox ?? current.sandbox,
            };
            if (patch.notify !== undefined) {
              yield* Settings.set(NOTIFY_SETTINGS_KEY, encodeJson(next.notify)).pipe(withDb);
            }
            if (patch.sandbox !== undefined) {
              yield* Settings.set(SANDBOX_SETTINGS_KEY, encodeJson(next.sandbox)).pipe(withDb);
            }
            // Memory follows the disk: a failed write (a defect) leaves the old settings in force.
            yield* SubscriptionRef.set(ref, next);
            return next;
          }),
        );

      return {
        get: () => SubscriptionRef.getUnsafe(ref),
        update,
        changes: SubscriptionRef.changes(ref),
      };
    }),
  );
