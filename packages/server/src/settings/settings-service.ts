import {
  AGENT_CLI_DEFAULTS,
  AGENT_CLI_SETTINGS_KEY,
  OUTSIDE_DEFAULTS,
  OUTSIDE_SETTINGS_KEY,
  OutsidePrefs,
  AgentCliPrefs,
  type AgentCliStatus,
  ATTACHMENT_CAP_CEILING,
  ATTACHMENT_CAP_FLOOR,
  ATTACHMENT_DEFAULTS,
  ATTACHMENTS_SETTINGS_KEY,
  AttachmentPrefs,
  type AppSettings,
  BACKGROUND_DEFAULTS,
  BACKGROUND_SETTINGS_KEY,
  BackgroundPrefs,
  TEXT_INLINE_CEILING,
  BROWSER_DEFAULTS,
  BROWSER_SETTINGS_KEY,
  BrowserPrefs,
  clampBrowserTabCap,
  COMPUTER_DEFAULTS,
  COMPUTER_SETTINGS_KEY,
  ComputerPrefs,
  DEVICE_DEFAULTS,
  POWER_DEFAULTS,
  POWER_SETTINGS_KEY,
  PowerPrefs,
  type ReleaseUpdateView,
  DEVICE_SETTINGS_KEY,
  DevicePrefs,
  NOTIFY_DEFAULTS,
  NOTIFY_SETTINGS_KEY,
  NotifySettings,
  ONBOARDING_DEFAULTS,
  ONBOARDING_SETTINGS_KEY,
  ONBOARDING_STEPS,
  OnboardingPrefs,
  SANDBOX_DEFAULTS,
  SANDBOX_SETTINGS_KEY,
  type SandboxMode,
  type SandboxPathIssue,
  SandboxPrefs,
  SESSION_SEARCH_DEFAULTS,
  CHAT_DEFAULTS,
  CHAT_SETTINGS_KEY,
  ChatPrefs,
  SESSION_SEARCH_SETTINGS_KEY,
  SessionSearchPrefs,
  SettingsInvalid,
  parseAllowlistEntry,
  lockedSettingChanged,
  type LockableSetting,
  parsePolicyFields,
  type TeamPolicy,
  type TeamPolicyView,
  withLockedValues,
} from "@aftermath/contracts";
import { Context, Effect, Layer, Option, Schema, Semaphore, Stream, SubscriptionRef } from "effect";
import { SqlClient } from "effect/sql";
import * as Settings from "../db/settings.js";
import { setSandboxExtraWriteRoots } from "../git/project-git-dir.js";
import { loginPathReady } from "../login-path.js";

/*
 * App settings (phase 9): notifications and the owner's extra sandbox write paths, stored as JSON
 * under `notify` and `sandbox` in the phase-6 `settings` table (one row each, upserted). Read once
 * at boot and kept in memory: a turn or a notification never reads the disk. Writes are
 * serialised and transactional, so racing updates apply one after another and the last one
 * wins whole.
 */

/** Validates one extra write path (T3's `validateExtraWritePath` bound to the account config dirs). */
export type ValidatePath = (path: string) => "ok" | SandboxPathIssue;

export interface SettingsPatch {
  readonly notify?: NotifySettings;
  readonly sandbox?: SandboxPrefs;
  readonly device?: DevicePrefs;
  readonly browser?: BrowserPrefs;
  readonly computer?: ComputerPrefs;
  readonly power?: PowerPrefs;
  readonly background?: BackgroundPrefs;
  readonly attachments?: AttachmentPrefs;
  readonly onboarding?: OnboardingPrefs;
  readonly sessionSearch?: SessionSearchPrefs;
  readonly chat?: ChatPrefs;
  readonly agentCli?: AgentCliPrefs;
  readonly outside?: OutsidePrefs;
}

export interface SettingsServiceShape {
  /** The current settings, from memory. */
  readonly get: () => AppSettings;
  /** Each given section replaces the stored one whole; the first bad sandbox path is reported by index. */
  readonly update: (patch: SettingsPatch) => Effect.Effect<AppSettings, SettingsInvalid>;
  /** The current settings on subscribe, then every change. */
  readonly changes: Stream.Stream<AppSettings>;
  /**
   * Review P9-M2: re-checks every stored extra write path now (after the login PATH lookup, so
   * R9-7c sees the PATH the children get) and publishes the result as `sandboxPathIssues` when
   * it changed. Returns each path's issue, `null` for a valid one. A turn calls it before
   * composing its policy.
   */
  readonly recheckPaths: () => Effect.Effect<ReadonlyArray<SandboxPathIssue | null>>;
  /** The keep-awake loop's decision, published with the settings (the sidebar shows it). Not stored. */
  readonly setKeepingAwake: (on: boolean) => Effect.Effect<void>;
  /** The release update's state, published with the settings (the rail's update tile). Not stored. */
  readonly setReleaseUpdate: (view: ReleaseUpdateView) => Effect.Effect<void>;
  /** The agent CLIs' state, published with the settings. Not stored. */
  readonly setAgentCliStatus: (status: AgentCliStatus) => Effect.Effect<void>;
  /** The release updater registers the owner's "Restart to update" here once it runs. */
  readonly onInstallRelease: (install: () => void) => void;
  /** `InstallReleaseUpdate`: hands the owner's consent to the release updater (none: a no-op). */
  readonly installRelease: () => Effect.Effect<void>;
  /** The release updater registers its manual/wake check here once it runs. */
  readonly onCheckRelease: (check: () => void) => void;
  /** `CheckReleaseUpdate`: asks the release updater to check GitHub Releases now (none: a no-op). */
  readonly checkRelease: () => Effect.Effect<void>;
  /**
   * Cloud 4d: the team policy in force (its signature already checked), or null. Its locked
   * settings take their locked values (published, and in force for every reader of `get`), an
   * update that would change one is refused (`SettingsInvalid` `locked`), and the settings carry
   * the policy's view for the apps. Lifting a lock brings back the stored value.
   */
  readonly setPolicy: (policy: TeamPolicy | null) => Effect.Effect<void>;
  /** Cloud 4d: the policy in force (the one restored at boot until the control plane sends one). */
  readonly currentPolicy: () => TeamPolicy | null;
}

/** Cloud 4d: where the last checked team policy is kept (`TeamPolicy` as JSON). */
export const TEAM_POLICY_SETTINGS_KEY = "teamPolicy";

/** What the apps see of a policy. */
export const policyView = (policy: TeamPolicy): TeamPolicyView => ({
  teamId: policy.teamId,
  version: policy.version,
  locked: Object.keys(policy.locked),
  allowedModels: policy.allowedModels,
  minAppVersion: policy.minAppVersion,
});

/** `next` with each field `policy` locks set back to its value in `stored` (never the locked value). */
export const keepStoredLocked = (next: AppSettings, stored: AppSettings, policy: TeamPolicy | null): AppSettings => {
  if (policy === null) return next;
  const out: Record<string, unknown> = { ...next };
  for (const key of Object.keys(policy.locked) as LockableSetting[]) {
    const [section, field] = key.split(".") as [string, string];
    const was = stored[section as keyof AppSettings] as Record<string, unknown> | undefined;
    const now = out[section] as Record<string, unknown> | undefined;
    if (was === undefined || now === undefined || was === now) continue;
    const { [field]: _locked, ...rest } = now;
    out[section] = field in was ? { ...rest, [field]: was[field] } : rest;
  }
  return out as AppSettings;
};

/** `base` (the stored settings) as in force under `policy`: locked values in place, the view added. */
export const effectiveSettings = (base: AppSettings, policy: TeamPolicy | null): AppSettings => {
  const { policy: _old, ...rest } = base;
  if (policy === null) return rest;
  return { ...withLockedValues(rest, policy), policy: policyView(policy) };
};

/** DB failures surface as defects; the RPC layer maps them. */
export class SettingsService extends Context.Service<SettingsService, SettingsServiceShape>()(
  "aftermath/SettingsService",
) {}

const log = (line: string) => Effect.sync(() => console.error(`[server] ${line}`));

const decodeNotify = Schema.decodeUnknownOption(Schema.fromJsonString(NotifySettings));
const decodeSandbox = Schema.decodeUnknownOption(Schema.fromJsonString(SandboxPrefs));
const decodeDevice = Schema.decodeUnknownOption(Schema.fromJsonString(DevicePrefs));
const decodeBrowser = Schema.decodeUnknownOption(Schema.fromJsonString(BrowserPrefs));
const decodeComputer = Schema.decodeUnknownOption(Schema.fromJsonString(ComputerPrefs));
const decodePower = Schema.decodeUnknownOption(Schema.fromJsonString(PowerPrefs));
const decodeBackground = Schema.decodeUnknownOption(Schema.fromJsonString(BackgroundPrefs));
const decodeAttachments = Schema.decodeUnknownOption(Schema.fromJsonString(AttachmentPrefs));
const decodeOnboarding = Schema.decodeUnknownOption(Schema.fromJsonString(OnboardingPrefs));
const decodeSessionSearch = Schema.decodeUnknownOption(Schema.fromJsonString(SessionSearchPrefs));
const decodeChat = Schema.decodeUnknownOption(Schema.fromJsonString(ChatPrefs));
const decodeOutside = Schema.decodeUnknownOption(Schema.fromJsonString(OutsidePrefs));
const decodeAgentCli = Schema.decodeUnknownOption(Schema.fromJsonString(AgentCliPrefs));
const encodeJson = (value: unknown) => JSON.stringify(value);

const clamp = (value: number, low: number, high: number): number => Math.min(high, Math.max(low, Math.round(value)));

/** The attachment caps as stored: each within its floor and ceiling (Settings' fields are free numbers). */
export const cleanAttachmentPrefs = (prefs: AttachmentPrefs): AttachmentPrefs => ({
  pdfMaxBytes: clamp(prefs.pdfMaxBytes, ATTACHMENT_CAP_FLOOR, ATTACHMENT_CAP_CEILING),
  textInlineMaxBytes: clamp(prefs.textInlineMaxBytes, ATTACHMENT_CAP_FLOOR, TEXT_INLINE_CEILING),
  fileMaxBytes: clamp(prefs.fileMaxBytes, ATTACHMENT_CAP_FLOOR, ATTACHMENT_CAP_CEILING),
});

/** The onboarding state as stored: each finished step once, in the steps' order. */
export const cleanOnboardingPrefs = (prefs: OnboardingPrefs): OnboardingPrefs => ({
  status: prefs.status,
  step: prefs.step,
  finished: ONBOARDING_STEPS.filter((step) => prefs.finished.includes(step)),
  ...(prefs.workspace === undefined ? {} : { workspace: prefs.workspace }),
});

/**
 * The duplicate key of an accepted (already normalised) path: NFC and lower case, because APFS is
 * case-insensitive and normalisation-insensitive by default, so `/Users/a/x` and `/users/a/x` are
 * one folder.
 */
const duplicateKey = (path: string) => path.normalize("NFC").toLowerCase();

/**
 * The browser allowlist as stored: each entry trimmed and lower-cased, unparseable ones and
 * duplicates dropped (Settings checks each entry as it is typed; this is the server's own word).
 */
export const cleanBrowserPrefs = (prefs: BrowserPrefs): BrowserPrefs => {
  const seen = new Set<string>();
  const agentAllowlist: string[] = [];
  for (const raw of prefs.agentAllowlist) {
    const entry = raw.trim().toLowerCase();
    if (parseAllowlistEntry(entry) === null || seen.has(entry)) continue;
    seen.add(entry);
    agentAllowlist.push(entry);
  }
  const chromeImportProjects = prefs.chromeImportProjects === null ? null : [...new Set(prefs.chromeImportProjects.filter((id) => id !== ""))];
  return {
    claudeUsesBrowser: prefs.claudeUsesBrowser,
    agentAllowlist,
    tabCap: clampBrowserTabCap(prefs.tabCap),
    chromeImport: prefs.chromeImport,
    chromeImportPrompt: prefs.chromeImportPrompt,
    chromeImportProjects,
  };
};

/** The first refused path, or none. */
export const firstInvalidPath = (
  paths: ReadonlyArray<string>,
  validatePath: ValidatePath,
): SettingsInvalid | undefined => {
  const seen = new Set<string>();
  for (const [index, path] of paths.entries()) {
    const verdict = validatePath(path);
    if (verdict !== "ok") return new SettingsInvalid({ reason: verdict, index });
    const key = duplicateKey(path);
    if (seen.has(key)) return new SettingsInvalid({ reason: "duplicate", index });
    seen.add(key);
  }
  return undefined;
};

export const settingsServiceLayer = (
  validatePath: ValidatePath,
  opts: {
    /**
     * E2E only (`ServerConfig.testNewChatSandbox`): the new-chat sandbox while the owner has not
     * chosen one, in place of `NEW_CHAT_SANDBOX_DEFAULT`.
     */
    readonly newChatSandboxDefault?: SandboxMode | undefined;
    /**
     * E2E only (`ServerConfig.testOnboarding`): the onboarding state while none is stored, in
     * place of `ONBOARDING_DEFAULTS` (`done`: specs written before onboarding never see it).
     */
    readonly onboardingDefault?: OnboardingPrefs | undefined;
    /** E2E only (`ServerConfig.testTeamPolicy`): a team policy in force from boot. */
    readonly policy?: TeamPolicy | undefined;
  } = {},
) =>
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

      const loadPolicy = Effect.gen(function* () {
        const raw = yield* Settings.get(TEAM_POLICY_SETTINGS_KEY).pipe(withDb);
        if (Option.isNone(raw)) return null;
        try {
          const v = JSON.parse(raw.value) as Record<string, unknown>;
          const fields = parsePolicyFields(v);
          if (typeof v.teamId !== "string" || typeof v.version !== "number" || typeof fields === "string") throw new Error("unreadable");
          return { teamId: v.teamId, version: v.version, ...fields } satisfies TeamPolicy;
        } catch {
          yield* log("settings: stored team policy unreadable, none in force");
          return null;
        }
      });

      const initial: AppSettings = {
        notify: yield* load(NOTIFY_SETTINGS_KEY, decodeNotify, NOTIFY_DEFAULTS),
        sandbox: yield* load(SANDBOX_SETTINGS_KEY, decodeSandbox, SANDBOX_DEFAULTS).pipe(
          Effect.map((s) =>
            s.newChats === undefined && opts.newChatSandboxDefault !== undefined
              ? { ...s, newChats: opts.newChatSandboxDefault }
              : s,
          ),
        ),
        device: yield* load(DEVICE_SETTINGS_KEY, decodeDevice, DEVICE_DEFAULTS),
        browser: yield* load(BROWSER_SETTINGS_KEY, decodeBrowser, BROWSER_DEFAULTS),
        computer: yield* load(COMPUTER_SETTINGS_KEY, decodeComputer, COMPUTER_DEFAULTS),
        power: yield* load(POWER_SETTINGS_KEY, decodePower, POWER_DEFAULTS),
        background: yield* load(BACKGROUND_SETTINGS_KEY, decodeBackground, BACKGROUND_DEFAULTS),
        attachments: yield* load(ATTACHMENTS_SETTINGS_KEY, decodeAttachments, ATTACHMENT_DEFAULTS),
        onboarding: yield* load(ONBOARDING_SETTINGS_KEY, decodeOnboarding, opts.onboardingDefault ?? ONBOARDING_DEFAULTS),
        sessionSearch: yield* load(SESSION_SEARCH_SETTINGS_KEY, decodeSessionSearch, SESSION_SEARCH_DEFAULTS),
        chat: yield* load(CHAT_SETTINGS_KEY, decodeChat, CHAT_DEFAULTS),
        agentCli: yield* load(AGENT_CLI_SETTINGS_KEY, decodeAgentCli, AGENT_CLI_DEFAULTS),
        outside: yield* load(OUTSIDE_SETTINGS_KEY, decodeOutside, OUTSIDE_DEFAULTS),
        keepingAwake: false,
      };
      // Review m-2: a git include into an extra write path is refused, so the git check knows them.
      setSandboxExtraWriteRoots(initial.sandbox.extraWritePaths);
      /** The stored settings (and the not-stored lines); `ref` holds them as in force under `policy`. */
      let base: AppSettings = initial;
      // Cloud 4d: the last policy whose signature checked out, kept in the host's own database so a
      // restart (or a control plane that does not answer) keeps it in force until a newer one comes.
      let policy: TeamPolicy | null = opts.policy ?? (yield* loadPolicy);
      const ref = yield* SubscriptionRef.make(effectiveSettings(initial, policy));
      const writes = yield* Semaphore.make(1);
      /** The release updater's "Restart to update" (registered once it runs; never in a dev run). */
      let releaseInstall: (() => void) | undefined;
      let releaseCheck: (() => void) | undefined;
      /** Sets `base` and publishes it as in force. */
      const publish = (next: AppSettings) => {
        base = next;
        return SubscriptionRef.set(ref, effectiveSettings(next, policy));
      };

      /** Each stored path's issue now, `null` when valid (R9-7c reads the merged login PATH). */
      const issuesOf = (paths: ReadonlyArray<string>): ReadonlyArray<SandboxPathIssue | null> =>
        paths.map((path) => {
          const verdict = validatePath(path);
          return verdict === "ok" ? null : verdict;
        });
      const sameIssues = (a: ReadonlyArray<SandboxPathIssue | null> | undefined, b: ReadonlyArray<SandboxPathIssue | null>) =>
        a !== undefined && a.length === b.length && a.every((x, i) => x === b[i]);

      const recheckPaths: SettingsServiceShape["recheckPaths"] = () =>
        Effect.promise(loginPathReady).pipe(
          Effect.andThen(
            Semaphore.withPermit(
              writes,
              Effect.gen(function* () {
                const current = base;
                const issues = issuesOf(current.sandbox.extraWritePaths);
                if (!sameIssues(current.sandboxPathIssues, issues)) {
                  yield* publish({ ...current, sandboxPathIssues: issues });
                  if (issues.some((x) => x !== null)) yield* log("settings: a stored sandbox path is no longer valid");
                }
                return issues;
              }),
            ),
          ),
        );
      // Once the login PATH is known, the stored paths are checked against it (and published).
      yield* recheckPaths().pipe(Effect.forkScoped);

      const update: SettingsServiceShape["update"] = (patch) =>
        // Review P9-M2: a path is judged against the PATH the children get, so the login PATH
        // lookup is awaited first (bounded by its own deadline; instant once resolved).
        Effect.promise(loginPathReady).pipe(Effect.andThen(Semaphore.withPermit(
          writes,
          Effect.gen(function* () {
            // Cloud 4d: a setting the team locked keeps its locked value.
            const locked = lockedSettingChanged(patch as Readonly<Record<string, unknown>>, policy);
            if (locked !== undefined) return yield* Effect.fail(new SettingsInvalid({ reason: "locked", key: locked }));
            if (patch.sandbox !== undefined) {
              const invalid = firstInvalidPath(patch.sandbox.extraWritePaths, validatePath);
              if (invalid !== undefined) return yield* Effect.fail(invalid);
            }
            const current = base;
            const patched: AppSettings = {
              notify: patch.notify ?? current.notify,
              // A sandbox patch without `newChats`, `agentThreads` or `newChatMode` (a client from before it) keeps
              // the current choice.
              sandbox:
                patch.sandbox === undefined
                  ? current.sandbox
                  : {
                      ...patch.sandbox,
                      ...(patch.sandbox.newChats === undefined && current.sandbox.newChats !== undefined ? { newChats: current.sandbox.newChats } : {}),
                      ...(patch.sandbox.agentThreads === undefined && current.sandbox.agentThreads !== undefined
                        ? { agentThreads: current.sandbox.agentThreads }
                        : {}),
                      ...(patch.sandbox.newChatMode === undefined && current.sandbox.newChatMode !== undefined
                        ? { newChatMode: current.sandbox.newChatMode }
                        : {}),
                    },
              device: patch.device ?? current.device,
              browser: patch.browser === undefined ? current.browser : cleanBrowserPrefs(patch.browser),
              computer: patch.computer ?? current.computer,
              power: patch.power ?? current.power,
              background: patch.background ?? current.background,
              attachments: patch.attachments === undefined ? current.attachments : cleanAttachmentPrefs(patch.attachments),
              onboarding: patch.onboarding === undefined ? current.onboarding : cleanOnboardingPrefs(patch.onboarding),
              sessionSearch: patch.sessionSearch ?? current.sessionSearch,
              chat: patch.chat ?? current.chat,
              agentCli: patch.agentCli ?? current.agentCli,
              outside: patch.outside ?? current.outside,
              ...(current.agentCliStatus === undefined ? {} : { agentCliStatus: current.agentCliStatus }),
              keepingAwake: current.keepingAwake ?? false,
              ...(current.releaseUpdate === undefined ? {} : { releaseUpdate: current.releaseUpdate }),
              // Every accepted path was just validated; untouched paths keep their last check.
              ...(patch.sandbox !== undefined
                ? { sandboxPathIssues: patch.sandbox.extraWritePaths.map(() => null) }
                : current.sandboxPathIssues === undefined
                  ? {}
                  : { sandboxPathIssues: current.sandboxPathIssues }),
            };
            // A locked field keeps the person's own stored value (the patch carries the locked one,
            // read off the effective settings): lifting the lock brings it back.
            const next = keepStoredLocked(patched, current, policy);
            // Both rows in one transaction, and memory set only after it committed; the pair is
            // uninterruptible, so a client leaving mid-write never splits memory from disk. A
            // failed write (a defect) leaves the old settings in force.
            const write = Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql
                .withTransaction(
                  Effect.gen(function* () {
                    if (patch.notify !== undefined) {
                      yield* Settings.set(NOTIFY_SETTINGS_KEY, encodeJson(next.notify));
                    }
                    if (patch.sandbox !== undefined) {
                      yield* Settings.set(SANDBOX_SETTINGS_KEY, encodeJson(next.sandbox));
                    }
                    if (patch.device !== undefined) {
                      yield* Settings.set(DEVICE_SETTINGS_KEY, encodeJson(next.device));
                    }
                    if (patch.browser !== undefined) {
                      yield* Settings.set(BROWSER_SETTINGS_KEY, encodeJson(next.browser));
                    }
                    if (patch.computer !== undefined) {
                      yield* Settings.set(COMPUTER_SETTINGS_KEY, encodeJson(next.computer));
                    }
                    if (patch.power !== undefined) {
                      yield* Settings.set(POWER_SETTINGS_KEY, encodeJson(next.power));
                    }
                    if (patch.background !== undefined) {
                      yield* Settings.set(BACKGROUND_SETTINGS_KEY, encodeJson(next.background));
                    }
                    if (patch.attachments !== undefined) {
                      yield* Settings.set(ATTACHMENTS_SETTINGS_KEY, encodeJson(next.attachments));
                    }
                    if (patch.onboarding !== undefined) {
                      yield* Settings.set(ONBOARDING_SETTINGS_KEY, encodeJson(next.onboarding));
                    }
                    if (patch.sessionSearch !== undefined) {
                      yield* Settings.set(SESSION_SEARCH_SETTINGS_KEY, encodeJson(next.sessionSearch));
                    }
                    if (patch.chat !== undefined) {
                      yield* Settings.set(CHAT_SETTINGS_KEY, encodeJson(next.chat));
                    }
                    if (patch.outside !== undefined) {
                      yield* Settings.set(OUTSIDE_SETTINGS_KEY, encodeJson(next.outside));
                    }
                    if (patch.agentCli !== undefined) {
                      yield* Settings.set(AGENT_CLI_SETTINGS_KEY, encodeJson(next.agentCli));
                    }
                  }),
                )
                .pipe(Effect.orDie);
              yield* publish(next);
              setSandboxExtraWriteRoots(next.sandbox.extraWritePaths);
            }).pipe(withDb, Effect.uninterruptible);
            yield* write;
            return SubscriptionRef.getUnsafe(ref);
          }),
        )));

      return {
        get: () => SubscriptionRef.getUnsafe(ref),
        update,
        changes: SubscriptionRef.changes(ref),
        recheckPaths,
        setKeepingAwake: (on) =>
          Semaphore.withPermit(
            writes,
            Effect.suspend(() => (base.keepingAwake === on ? Effect.void : publish({ ...base, keepingAwake: on }))),
          ),
        setReleaseUpdate: (view) =>
          Semaphore.withPermit(
            writes,
            Effect.suspend(() =>
              JSON.stringify(base.releaseUpdate) === JSON.stringify(view) ? Effect.void : publish({ ...base, releaseUpdate: view }),
            ),
          ),
        setAgentCliStatus: (status) =>
          Semaphore.withPermit(
            writes,
            Effect.suspend(() =>
              JSON.stringify(base.agentCliStatus) === JSON.stringify(status) ? Effect.void : publish({ ...base, agentCliStatus: status }),
            ),
          ),
        onInstallRelease: (install) => {
          releaseInstall = install;
        },
        installRelease: () => Effect.sync(() => releaseInstall?.()),
        onCheckRelease: (check) => {
          releaseCheck = check;
        },
        checkRelease: () => Effect.sync(() => releaseCheck?.()),
        setPolicy: (next) =>
          Semaphore.withPermit(
            writes,
            Effect.gen(function* () {
              if (JSON.stringify(next) !== JSON.stringify(policy)) {
                yield* (next === null ? Settings.remove(TEAM_POLICY_SETTINGS_KEY) : Settings.set(TEAM_POLICY_SETTINGS_KEY, encodeJson(next))).pipe(withDb);
              }
              policy = next;
              yield* publish(base);
            }),
          ),
        currentPolicy: () => policy,
      };
    }),
  );
