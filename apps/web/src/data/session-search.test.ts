import type { SessionIndexStatus } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { indexedCopy, indexSettling } from "./session-search";

const status = (over: Partial<SessionIndexStatus> = {}): SessionIndexStatus => ({
  enabled: true,
  claudeCodeSessions: 0,
  codexSessions: 0,
  refreshing: false,
  lastRefreshMs: null,
  codexNote: null,
  ...over,
});

test("the index settles once no refresh runs and an opt-out's delete has landed", () => {
  expect(indexSettling(status({ refreshing: true }))).toBe(true);
  expect(indexSettling(status({ claudeCodeSessions: 3 }))).toBe(false);
  // Off with rows still there: the server's delete has not landed yet.
  expect(indexSettling(status({ enabled: false, claudeCodeSessions: 12 }))).toBe(true);
  expect(indexSettling(status({ enabled: false }))).toBe(false);
});

test("indexedCopy counts both sources and says when indexing runs", () => {
  expect(indexedCopy(status({ claudeCodeSessions: 1 }))).toBe("1 outside session indexed.");
  expect(indexedCopy(status({ claudeCodeSessions: 2, codexSessions: 1, refreshing: true }))).toBe("3 outside sessions indexed (indexing…).");
});
