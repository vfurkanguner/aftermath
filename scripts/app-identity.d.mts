// Types for app-identity.mjs (the Mac app's release identity).
export const APP_ID: string;
export const APP_HELPER_ID: string;
export const COMPUTER_USE_BUNDLE_ID: string;
export interface IdentityCopy {
  readonly file: string;
  readonly pattern: RegExp;
  readonly want: string;
}
export const IDENTITY_COPIES: readonly IdentityCopy[];
export function identityMismatches(root: string, read?: (file: string) => string): string[];
