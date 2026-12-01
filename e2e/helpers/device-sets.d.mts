export declare const DEVICE_SET_PREFIX: string;
export declare const OWNER_FILE: string;
export declare function isOwnedSetPath(set: string): boolean;
export declare function destroySet(set: string): void;
export declare function sweepStaleDeviceSets(): { swept: number; kept: number; refused: number };
export declare const NESTED_SETS: string[];
