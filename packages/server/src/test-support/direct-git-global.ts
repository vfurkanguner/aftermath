/*
 * Test global setup (vite.config.ts `globalSetup`): resolves the direct git once, in the main
 * process, before any worker starts. Importing `direct-git.ts` runs it; the PATH and the cached
 * answer it sets are inherited by the workers, whose per-file setup then only reads them.
 */
import "./direct-git.js";

export default (): void => {};
