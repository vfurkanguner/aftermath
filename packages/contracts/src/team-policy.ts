/*
 * Cloud 4d (cloud spec, UX decision 4): a team's policy. A team's member managers
 * (`members.manage`) set it on the control plane (the auth Worker); the Worker signs it with its
 * signing key (an ES256 JWT, `typ` `TEAM_POLICY_TYP`) and serves it to the team's members and, in
 * the heartbeat answer, to the team's hosts. Hosts and apps act on a policy only once its signature
 * checks out against the Worker's JWKS; a tampered one is refused whole.
 *
 * A policy holds:
 * - `locked`: settings the team fixes (`LOCKABLE_SETTINGS` keys, each with its value). The host
 *   applies the value, refuses an `UpdateSettings` that would change it, and Settings shows the
 *   control disabled and marked "Managed by your team".
 * - `allowedModels`: the models agents may run (`null`: any). A model outside it cannot be picked
 *   for a new chat nor started. An entry ending in `*` allows every model id it starts.
 * - `minAppVersion`: apps below it are told to update and refused by the team's hosts (`null`: any).
 *
 * Pure TypeScript (no Effect): the Worker imports it too.
 */

export const TEAM_POLICY_TYP = "team-policy+jwt";
/** The `aud` of a policy token: only the apps and hosts that read team policies. */
export const TEAM_POLICY_AUDIENCE = "aftermath-team-policy";
/** A signed policy is good this long; hosts get a fresh one with every heartbeat. */
export const TEAM_POLICY_TTL_S = 7 * 24 * 60 * 60;
export const TEAM_POLICY_MODELS_MAX = 50;
const MODEL_ID = /^[A-Za-z0-9._:@/\-[\]]{1,100}\*?$/;
const VERSION = /^\d{1,6}(\.\d{1,6}){0,3}$/;

/** The settings a team may lock: `section.field` of `AppSettings`, with the values each accepts. */
export const LOCKABLE_SETTINGS = {
  "notify.enabled": { label: "Notifications", values: [true, false] },
  "sandbox.newChats": { label: "Sandbox for new threads", values: ["on", "off"] },
  "sandbox.newChatMode": { label: "Approvals for new threads", values: ["auto", "ask"] },
  "device.claudeUsesDevice": { label: "Let Claude use the device", values: [true, false] },
  "browser.claudeUsesBrowser": { label: "Let Claude use the browser", values: [true, false] },
  "browser.chromeImport": { label: "Import browser sessions from Chrome", values: [true, false] },
  "computer.claudeUsesApps": { label: "Let Claude use your apps", values: [true, false] },
  "outside.allowed": { label: "Let other agents use Aftermath", values: [false] },
  "power.keepAwake": { label: "Keep the Mac awake", values: ["always", "while-working", "off"] },
} as const satisfies Record<string, { readonly label: string; readonly values: readonly (string | boolean)[] }>;
export type LockableSetting = keyof typeof LOCKABLE_SETTINGS;
export const LOCKABLE_SETTING_KEYS = Object.keys(LOCKABLE_SETTINGS) as LockableSetting[];
export type LockedValue = string | boolean;

export const isLockableSetting = (key: unknown): key is LockableSetting =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(LOCKABLE_SETTINGS, key);

export interface TeamPolicy {
  readonly teamId: string;
  /** Grows with every change: a host keeps the newest it has seen. */
  readonly version: number;
  readonly locked: Readonly<Partial<Record<LockableSetting, LockedValue>>>;
  readonly allowedModels: readonly string[] | null;
  readonly minAppVersion: string | null;
}

/** A policy the request body (or a token's payload) names, or a string saying what is wrong with it. */
export const parsePolicyFields = (body: {
  readonly locked?: unknown;
  readonly allowedModels?: unknown;
  readonly minAppVersion?: unknown;
}): Pick<TeamPolicy, "locked" | "allowedModels" | "minAppVersion"> | string => {
  const locked: Partial<Record<LockableSetting, LockedValue>> = {};
  if (body.locked !== undefined && body.locked !== null) {
    if (typeof body.locked !== "object" || Array.isArray(body.locked)) return "locked is an object of setting keys and values";
    for (const [key, value] of Object.entries(body.locked as Record<string, unknown>)) {
      if (!isLockableSetting(key)) return `locked names a setting that cannot be locked: ${key}`;
      if (!(LOCKABLE_SETTINGS[key].values as readonly unknown[]).includes(value)) return `locked ${key} has a value it does not take`;
      locked[key] = value as LockedValue;
    }
  }
  let allowedModels: string[] | null = null;
  if (body.allowedModels !== undefined && body.allowedModels !== null) {
    if (!Array.isArray(body.allowedModels) || body.allowedModels.length > TEAM_POLICY_MODELS_MAX) return `allowedModels is a list (up to ${TEAM_POLICY_MODELS_MAX}) or null`;
    if (!body.allowedModels.every((m) => typeof m === "string" && MODEL_ID.test(m))) return "allowedModels has an entry that is not a model id";
    allowedModels = [...new Set(body.allowedModels as string[])];
  }
  let minAppVersion: string | null = null;
  if (body.minAppVersion !== undefined && body.minAppVersion !== null && body.minAppVersion !== "") {
    if (typeof body.minAppVersion !== "string" || !VERSION.test(body.minAppVersion)) return "minAppVersion is a version like 1.4.0, or null";
    minAppVersion = body.minAppVersion;
  }
  return { locked, allowedModels, minAppVersion };
};

/** The policy a verified token's payload carries, or null when it is not one. */
export const policyOfPayload = (payload: Record<string, unknown>): TeamPolicy | null => {
  if (typeof payload.sub !== "string" || payload.sub === "") return null;
  if (typeof payload.ver !== "number" || !Number.isSafeInteger(payload.ver) || payload.ver < 0) return null;
  const fields = parsePolicyFields({ locked: payload.locked, allowedModels: payload.allowedModels, minAppVersion: payload.minAppVersion });
  if (typeof fields === "string") return null;
  return { teamId: payload.sub, version: payload.ver, ...fields };
};

/** True when `policy` lets agents run `model` (no policy, or no list: every model). */
export const modelAllowed = (policy: Pick<TeamPolicy, "allowedModels"> | null | undefined, model: string): boolean => {
  const list = policy?.allowedModels;
  if (list === null || list === undefined) return true;
  return list.some((entry) => (entry.endsWith("*") ? model.startsWith(entry.slice(0, -1)) : entry === model));
};

/** The words a held-back turn shows when its model is not one the team allows. */
export const modelNotAllowedNotice = (model: string): string =>
  `Your team does not allow the model ${model}. Pick one of the models your team allows in a new thread.`;

const parts = (version: string): number[] => {
  const core = /^v?(\d+(?:\.\d+)*)/.exec(version.trim());
  return core === null ? [] : core[1]!.split(".").map((n) => Number(n));
};

/** -1, 0 or 1 as `a` is below, at or above `b` (numeric parts; a pre-release suffix is ignored). */
export const compareVersions = (a: string, b: string): number => {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
};

/**
 * True when an app at `appVersion` is below the policy's minimum. An app whose version cannot be
 * read (a dev build says `0.0.0`, which is below any minimum) counts as below.
 */
export const belowMinimumVersion = (policy: Pick<TeamPolicy, "minAppVersion"> | null | undefined, appVersion: string): boolean => {
  const min = policy?.minAppVersion;
  if (min === null || min === undefined) return false;
  if (parts(appVersion).length === 0) return true;
  return compareVersions(appVersion, min) < 0;
};

export const updateRequiredNotice = (minAppVersion: string): string =>
  `Your team needs Aftermath ${minAppVersion} or later. Update Aftermath to keep using the team's machines.`;

/** The locked value at `key` of a settings-shaped object (`section.field`). */
export const settingValue = (settings: Readonly<Record<string, unknown>>, key: LockableSetting): unknown => {
  const [section, field] = key.split(".") as [string, string];
  const s = settings[section];
  return typeof s === "object" && s !== null ? (s as Record<string, unknown>)[field] : undefined;
};

/** `settings` with every locked value of `policy` in place (sections copied, never mutated). */
export const withLockedValues = <S extends Readonly<Record<string, unknown>>>(settings: S, policy: Pick<TeamPolicy, "locked"> | null | undefined): S => {
  if (policy === null || policy === undefined) return settings;
  const out: Record<string, unknown> = { ...settings };
  for (const [key, value] of Object.entries(policy.locked) as [LockableSetting, LockedValue][]) {
    const [section, field] = key.split(".") as [string, string];
    const s = out[section];
    if (typeof s !== "object" || s === null) continue;
    out[section] = { ...(s as Record<string, unknown>), [field]: value };
  }
  return out as S;
};

/**
 * The first locked setting `patch` (sections replaced whole, as `UpdateSettings` does) would set to
 * a value other than the locked one, or undefined. A section left out, or one that keeps the locked
 * value, is fine. A field the patch leaves out (an older client) is filled by the host and is fine.
 */
export const lockedSettingChanged = (
  patch: Readonly<Record<string, unknown>>,
  policy: Pick<TeamPolicy, "locked"> | null | undefined,
): LockableSetting | undefined => {
  if (policy === null || policy === undefined) return undefined;
  for (const [key, value] of Object.entries(policy.locked) as [LockableSetting, LockedValue][]) {
    const [section] = key.split(".") as [string];
    if (patch[section] === undefined) continue;
    const next = settingValue(patch, key);
    if (next !== undefined && next !== value) return key;
  }
  return undefined;
};
