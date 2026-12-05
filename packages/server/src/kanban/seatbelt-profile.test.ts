import type { SandboxPolicy } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { seatbeltProfile } from "./test-run.js";

/**
 * C0 §2 "Reads": a sandboxed suite's seatbelt profile denies reads of the policy's `denyRead`,
 * re-allows its `allowRead` after that (the later SBPL rule wins), and keeps the write rules.
 */

const policy: SandboxPolicy = {
  allowWrite: ["/work/repo"],
  denyWrite: ["/home/u/.claude"],
  denyRead: ["/home/u/.ssh", "/data"],
  allowRead: ["/data/attachments"],
};

const lines = (profile: string): string[] => profile.split("\n");
const indexOf = (profile: string, prefix: string): number => lines(profile).findIndex((l) => l.startsWith(prefix));

test("denyRead becomes a file-read deny, allowRead a later file-read allow", () => {
  const profile = seatbeltProfile(policy);
  expect(lines(profile)).toContain('(deny file-read* (subpath "/home/u/.ssh") (subpath "/data"))');
  expect(lines(profile)).toContain('(allow file-read* (subpath "/data/attachments"))');
  const deny = indexOf(profile, "(deny file-read*");
  const allow = indexOf(profile, "(allow file-read*");
  expect(indexOf(profile, "(allow default)")).toBeLessThan(deny);
  expect(deny).toBeLessThan(allow);
});

test("the write rules are unchanged beside the read rules", () => {
  const profile = seatbeltProfile(policy);
  expect(lines(profile)).toContain("(deny file-write*)");
  expect(profile).toContain('(allow file-write* (subpath "/work/repo")');
  expect(lines(profile)).toContain('(deny file-write* (subpath "/home/u/.claude"))');
});

test("no read rules when denyRead is empty; no read allow when allowRead is empty", () => {
  const none = seatbeltProfile({ ...policy, denyRead: [], allowRead: ["/data/attachments"] });
  expect(none).not.toContain("file-read*");
  const denyOnly = seatbeltProfile({ ...policy, allowRead: [] });
  expect(denyOnly).toContain("(deny file-read*");
  expect(denyOnly).not.toContain("(allow file-read*");
});

test("a path with a quote or backslash is escaped in the read rules", () => {
  const profile = seatbeltProfile({ ...policy, denyRead: ['/home/u/we"ird\\dir'], allowRead: [] });
  expect(lines(profile)).toContain('(deny file-read* (subpath "/home/u/we\\"ird\\\\dir"))');
});
