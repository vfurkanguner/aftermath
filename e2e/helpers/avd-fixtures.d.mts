export declare const AVD_HOME_PREFIX: string;
export declare const OWNER_FILE: string;
export declare const AVD_NAME_PREFIX: string;
export declare const DISCOVERY_SUBPATH: string;
export declare const ANDROID_SDK: string;
export declare const EMULATOR: string;
export declare const AVDMANAGER: string;
export declare function startedAt(pid: number): number | null;
export declare function isOwnedAvdHome(dir: string): boolean;
export declare function fixtureImage(): { pkg: string; api: string } | null;
export declare function createAvdHome(): { dir: string; avd: string; home: string };
export declare function avdEnv(dir: string): Record<string, string>;
export declare function createAvd(dir: string, name: string, opts?: { keyboard?: boolean; secure?: boolean }): { name: string; api: number };
/** Task 5: an installed Google Play image (ro.adb.secure=1), or null. */
export declare function secureImage(): { pkg: string; api: string } | null;
export declare function emulatorsOf(dir: string): { pid: number; startedAt: number; avd: string; grpcPort: number | null }[];
export declare function stopEmulatorsOf(dir: string): number;
export declare function destroyAvdHome(dir: string): void;
export declare function sweepStaleAvdHomes(): { swept: number; kept: number; refused: number };
