import { defineConfig } from "@playwright/test";

const TEST_TIMEOUT_MS = 30_000;

export default defineConfig({
  testDir: ".",
  testMatch: "*.spec.ts",
  // The live spec spends real money on the owner's Claude login: opt-in only.
  testIgnore: process.env.AFTERMATH_LIVE_CLAUDE === "1" ? [] : ["live-*.spec.ts"],
  globalSetup: "./helpers/global-setup.ts",
  workers: 1,
  retries: 0,
  fullyParallel: false,
  timeout: TEST_TIMEOUT_MS,
  outputDir: "./test-results",
  reporter: [["list"]],
});
