import type { Plugin } from "vite-plus";

export type TargetOs = "mac" | "linux" | "windows";
export const TARGET_OSES: ReadonlyArray<TargetOs>;
export const targetOs: (env?: NodeJS.ProcessEnv) => TargetOs;
export const hostOs: (platform?: NodeJS.Platform) => TargetOs;
export const wordsFor: (os: TargetOs, text: string) => string;
export const rewriteWords: (os: TargetOs, code: string, parse: (code: string) => unknown) => string | null;
export const osWords: (os?: TargetOs) => Plugin;
