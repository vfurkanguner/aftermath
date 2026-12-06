import { GIT_RUNS, guarded } from "./tools.js";

/** `test`, skipped (loudly) where git cannot run (see `GIT_RUNS` in tools.ts). */
export const gitTest = guarded("git", GIT_RUNS);
