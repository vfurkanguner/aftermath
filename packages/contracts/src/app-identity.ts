/*
 * Aftermath's release identity (owner decision 2026-12-15): bundle id `co.getaftermath`, signed by
 * Soldd E-Ticaret (team W2PV8U8APL). The build scripts read the same ids from
 * scripts/app-identity.mjs; scripts/package.mjs checks the two agree.
 */

/** The Mac app's bundle id. */
export const APP_BUNDLE_ID = "co.getaftermath";
/** The Mac app's bundle id before the release identity: the release update that crosses the rename quits it too. */
export const LEGACY_APP_BUNDLE_ID = "local.aftermath.desktop";
/** The public repo whose GitHub releases are the app's update channel. */
export const RELEASES_REPO = "vfurkanguner/aftermath";
/** The Apple team that signs the Mac app (Developer ID): a release update must carry its signature. */
export const APP_TEAM_ID = "W2PV8U8APL";
