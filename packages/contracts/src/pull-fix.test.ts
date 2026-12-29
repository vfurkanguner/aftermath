import { expect, test } from "vite-plus/test";
import { pullFixMessage, pullFixWord } from "./pull-fix.js";

test("a fix is asked in full and shown in a few words", () => {
  const check = pullFixMessage({ kind: "check", name: "web", number: 212, check: "the photo", log: "a ``` b" });
  expect(check).not.toContain("a ``` b");
  expect(pullFixWord(check)).toBe("Fix the check that failed on web #212: the photo");
  expect(pullFixWord(pullFixMessage({ kind: "conflict", name: "web", number: 212, base: "main", files: ["src/api.ts"] }))).toBe("Fix the conflict in web #212");
  expect(pullFixWord('The check "x" failed on web #1. Why?')).toBeNull();
});
