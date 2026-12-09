export declare const STOP_AT_ENV: string;
export declare function stopAtFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): number | null;
export declare function pastStop(stopAt: number | null, now?: number): boolean;
export declare function globalTimeoutOf(stopAt: number | null | undefined, now?: number, argv?: readonly string[]): number | undefined;
export declare const TIME_BUDGET_REASON: string;
