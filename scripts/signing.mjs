// The code-signing identity the packaged app is signed with (2026-12-11).
//
// An ad hoc signature changes with every build, so macOS treats each manual update as a new app:
// privacy grants (Local Network, above all, which remote access needs) do not follow, even while
// System Settings still shows the switch on. A certificate gives the app a designated requirement
// (identifier + certificate) that stays the same from build to build, so the grants are kept.
//
// The identity is, in order:
//   1. `AFTERMATH_MAC_SIGN_IDENTITY` (or the older `AFTERMATH_SIGN_IDENTITY`): `-` (or `adhoc`) for
//      ad hoc; otherwise a name (or a part of one) or the SHA-1 hash of an identity in the keychain.
//      One that is not found fails the build.
//   2. A "Developer ID Application" identity in the keychain.
//   3. The local self-signed one, `LOCAL_IDENTITY_NAME` (make it in Keychain Access ›
//      Certificate Assistant › Create a Certificate…: Self Signed Root, Code Signing; then set its
//      Code Signing trust to "Always Trust").
//   4. Ad hoc, with a warning: the build still works, but privacy grants reset on each update.
// With `APPLE_TEAM_ID` set, the chosen identity must be that team's Developer ID (release signing,
// 2026-12-15). The env is read by the builder config's `macSigningFromEnv`, the one definition.
import { spawnSync } from "node:child_process";
import {
  APPLE_TEAM_ID_ENV,
  DEVELOPER_ID_PREFIX,
  LEGACY_SIGN_IDENTITY_ENV,
  MAC_SIGN_IDENTITY_ENV,
  macSigningFromEnv,
} from "../apps/desktop/electron-builder.config.mjs";

/** The env that names the identity (the older AFTERMATH_SIGN_IDENTITY is still read after it). */
export const SIGN_IDENTITY_ENV = MAC_SIGN_IDENTITY_ENV;
export { LEGACY_SIGN_IDENTITY_ENV };
export const LOCAL_IDENTITY_NAME = "Aftermath Local Signing";
/** `  1) 0123…CDEF "Name"` from `security find-identity -v -p codesigning`. */
const IDENTITY_LINE = /^\s*\d+\)\s+([0-9A-F]{40})\s+"(.+)"\s*$/;
const HASH = /^[0-9A-Fa-f]{40}$/;

/** The identities `security find-identity -v -p codesigning` lists (valid ones only). */
export const parseIdentities = (text) => {
  const out = [];
  for (const line of text.split("\n")) {
    const m = IDENTITY_LINE.exec(line);
    if (m !== null && !out.some((i) => i.hash === m[1])) out.push({ hash: m[1], name: m[2] });
  }
  return out;
};

/**
 * The name electron-builder takes (`mac.identity`): without the "Developer ID Application: "
 * prefix, which it refuses and adds itself; a non-Apple certificate by its own name.
 */
const builderIdentityOf = (name) => (name.startsWith(DEVELOPER_ID_PREFIX) ? name.slice(DEVELOPER_ID_PREFIX.length) : name);

/**
 * The chosen identity, refused when another valid identity has its name: the helper is signed by
 * hash but electron-builder finds the app's by name, so two same-named certificates (one made again
 * with the doc's recipe) could sign the app and its helper differently.
 */
const unique = (found, identities) => {
  const twins = identities.filter((i) => i.name === found.name && i.hash !== found.hash);
  if (twins.length > 0) {
    throw new Error(
      `two valid code-signing identities are named "${found.name}" (${[found, ...twins].map((i) => i.hash).join(", ")}): delete the old one in Keychain Access, or the app and its helper may be signed with different certificates`,
    );
  }
  return found;
};

const identity = (found, source) => ({
  kind: "identity",
  source,
  hash: found.hash,
  name: found.name,
  builderIdentity: builderIdentityOf(found.name),
  // Developer ID is time-stamped by Apple (as notarization will need); a local certificate is not.
  timestamp: found.name.startsWith(DEVELOPER_ID_PREFIX) ? undefined : "none",
});

/**
 * The identity to sign with, from the environment and the keychain's valid identities. Throws when
 * `AFTERMATH_MAC_SIGN_IDENTITY` names one that is not there (never silently ad hoc then), and when
 * `APPLE_TEAM_ID` is set and the identity is not that team's Developer ID.
 */
export const chooseIdentity = ({ env, identities }) => {
  const { requested: asked, adhoc, teamId } = macSigningFromEnv(env);
  const choice = (() => {
    if (adhoc) return { kind: "adhoc", source: "env" };
    if (asked !== undefined) {
      const found = HASH.test(asked) ? identities.find((i) => i.hash === asked.toUpperCase()) : identities.find((i) => i.name === asked) ?? identities.find((i) => i.name.includes(asked));
      if (found === undefined) {
        const named = env[MAC_SIGN_IDENTITY_ENV]?.trim() ? MAC_SIGN_IDENTITY_ENV : LEGACY_SIGN_IDENTITY_ENV;
        throw new Error(`${named}=${asked}: no valid code-signing identity by that name or hash in the keychain (security find-identity -v -p codesigning)`);
      }
      return identity(unique(found, identities), "env");
    }
    // A team asked for picks that team's Developer ID among several.
    const developerId = identities.find((i) => i.name.startsWith(DEVELOPER_ID_PREFIX) && (teamId === undefined || i.name.endsWith(`(${teamId})`)));
    if (developerId !== undefined) return identity(unique(developerId, identities), "developer-id");
    const local = identities.find((i) => i.name === LOCAL_IDENTITY_NAME);
    if (local !== undefined) return identity(unique(local, identities), "local");
    return { kind: "adhoc", source: "fallback" };
  })();
  if (teamId !== undefined && !(choice.kind === "identity" && isDeveloperId(choice) && choice.name.endsWith(`(${teamId})`))) {
    throw new Error(
      `${APPLE_TEAM_ID_ENV}=${teamId}: the signing identity is ${choice.kind === "identity" ? `"${choice.name}"` : "ad hoc"}, not a "${DEVELOPER_ID_PREFIX}… (${teamId})" one (is the certificate in the login keychain? security find-identity -v -p codesigning)`,
    );
  }
  return choice;
};

/** Whether the choice is an Apple Developer ID Application identity (the one Gatekeeper and notarization accept). */
export const isDeveloperId = (choice) => choice.kind === "identity" && choice.name.startsWith(DEVELOPER_ID_PREFIX);

/**
 * `codesign`'s time-stamp option: Apple's secure time stamp for a Developer ID (notarization
 * refuses a signature without one), none for a local certificate or ad hoc (as electron-builder
 * signs the app itself: `identity`'s `timestamp`).
 */
export const codesignTimestampArg = (choice) => (isDeveloperId(choice) ? "--timestamp" : "--timestamp=none");

/** The `TeamIdentifier=` `codesign -dvv` prints; undefined for "not set" (ad hoc, a local certificate). */
export const teamIdentifierOf = (codesignDvText) => {
  const team = /^TeamIdentifier=(.+)$/m.exec(codesignDvText)?.[1]?.trim();
  return team === undefined || team === "not set" ? undefined : team;
};

/** What `codesign` takes for `--sign`: the identity's hash, or `-` for ad hoc. */
export const codesignArg = (choice) => (choice.kind === "adhoc" ? "-" : choice.hash);

/**
 * How `codesign -dv` says a file is signed: `adhoc`, or the leaf certificate's name (the first
 * `Authority=`); undefined when it says neither.
 */
export const signatureOf = (codesignDvText) => {
  if (/^Signature=adhoc$/m.test(codesignDvText)) return "adhoc";
  return /^Authority=(.+)$/m.exec(codesignDvText)?.[1]?.trim();
};

/** The keychain's valid code-signing identities (none when `security` fails). */
export const keychainIdentities = () => {
  const result = spawnSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
  return result.status === 0 ? parseIdentities(result.stdout) : [];
};

/** The identity for this build, from `process.env` and the keychain. */
export const resolveSigningIdentity = (env = process.env) => chooseIdentity({ env, identities: keychainIdentities() });
