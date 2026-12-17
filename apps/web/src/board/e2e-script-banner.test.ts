import { type TestSettings, useE2eScriptCopy } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { offeredScript } from "./e2e-script-banner";

const base: TestSettings = {
  e2eCommand: "",
  projectFolder: "",
  appStartCommand: "",
  appUrl: "",
  timeoutMin: 30,
  quarantineReleaseAfter: 5,
  mainBatchHours: 3,
  suiteUnsandboxed: false,
  worktreeSetup: "",
  suggestedWorktreeSetup: "",
  mainBatchOn: false,
  testTurn: "auto",
  detected: null,
  defaultCommand: "pnpm exec e2e run",
  scripts: [
    { folder: "", script: "e2e", command: "pnpm run e2e" },
    { folder: "apps/web", script: "e2e:ui", command: "pnpm run e2e:ui" },
  ],
  scriptAsked: false,
};

test("AFT-563: a project with no e2e is asked once about its first package.json e2e script", () => {
  expect(offeredScript(base)).toEqual({ folder: "", script: "e2e", command: "pnpm run e2e" });
  expect(useE2eScriptCopy("pnpm run e2e")).toBe("Use `pnpm run e2e` as this project's e2e?");
  // Answered, already set up (config or command), nothing found, or not loaded: no question.
  expect(offeredScript({ ...base, scriptAsked: true })).toBeNull();
  expect(offeredScript({ ...base, detected: "e2e.config.ts" })).toBeNull();
  expect(offeredScript({ ...base, e2eCommand: "make e2e" })).toBeNull();
  expect(offeredScript({ ...base, scripts: [] })).toBeNull();
  expect(offeredScript(null)).toBeNull();
});
