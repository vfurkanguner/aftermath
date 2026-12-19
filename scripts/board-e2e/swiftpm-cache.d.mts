export type Pin = { identity: string; location: string; version: string | null; revision: string | null };
export type Ran = { status: number | null; stdout?: string; stderr?: string; error?: Error };
export type Runner = (command: string, args: string[], opts?: object) => Ran;
export type CacheOptions = {
  root: string;
  cacheRoot?: string;
  run?: Runner;
  fillMs?: number;
  waitMs?: number;
  log?: (line: string) => void;
};
export declare const SWIFTPM_CACHE_ENV: string;
export declare const IOS_PROJECT: string;
export declare const IOS_SCHEME: string;
export declare const RESOLVED_FILE: string;
export declare const MARKER: string;
export declare function defaultCacheRoot(env?: NodeJS.ProcessEnv): string;
export declare function packagePins(root: string): Pin[];
export declare function cacheKey(root: string): string;
export declare function cacheDirFor(root: string, cacheRoot?: string): string;
export declare function pinsText(pins: Pin[]): string;
export declare function packagesArgs(dir: string): string[];
export declare function fillCommand(root: string, dir: string): [string, string[]];
export declare function ensureSwiftPackages(opts: CacheOptions): { dir: string; output?: string } | { error: string; output?: string; dir?: undefined };
export declare function copySwiftPackages(from: string, dest: string, opts: { root: string }): string;
export declare function prepareSwiftPackages(
  opts: CacheOptions & { dest: string },
): { dir: string; output?: string; error?: undefined } | { error: string; output?: string; dir?: undefined };
