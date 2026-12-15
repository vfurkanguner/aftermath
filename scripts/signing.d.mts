// Types for signing.mjs (the packaged app's code-signing identity).
export const SIGN_IDENTITY_ENV: string;
export const LEGACY_SIGN_IDENTITY_ENV: string;
export const LOCAL_IDENTITY_NAME: string;
export interface KeychainIdentity {
  readonly hash: string;
  readonly name: string;
}
export type SigningChoice =
  | { readonly kind: "adhoc"; readonly source: "env" | "fallback" }
  | {
      readonly kind: "identity";
      readonly source: "env" | "developer-id" | "local";
      readonly hash: string;
      readonly name: string;
      readonly builderIdentity: string;
      readonly timestamp: "none" | undefined;
    };
export function parseIdentities(text: string): KeychainIdentity[];
export function chooseIdentity(input: { env: Record<string, string | undefined>; identities: readonly KeychainIdentity[] }): SigningChoice;
export function codesignArg(choice: SigningChoice): string;
export function isDeveloperId(choice: SigningChoice): boolean;
/** `--timestamp` for a Developer ID, `--timestamp=none` otherwise. */
export function codesignTimestampArg(choice: SigningChoice): "--timestamp" | "--timestamp=none";
/** The `TeamIdentifier=` of `codesign -dvv`, undefined when "not set". */
export function teamIdentifierOf(codesignDvText: string): string | undefined;
/** `adhoc`, the leaf certificate's name, or undefined (from `codesign -dvv`). */
export function signatureOf(codesignDvText: string): string | undefined;
export function keychainIdentities(): KeychainIdentity[];
export function resolveSigningIdentity(env?: Record<string, string | undefined>): SigningChoice;
