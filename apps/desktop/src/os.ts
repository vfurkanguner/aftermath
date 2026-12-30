/** The system this build is for (`AFTERMATH_TARGET_OS`, scripts/os-words.mjs); macOS unless the build says otherwise. */
declare const __AFTERMATH_OS__: string | undefined;
export const IS_MAC = typeof __AFTERMATH_OS__ !== "string" || __AFTERMATH_OS__ === "mac";
