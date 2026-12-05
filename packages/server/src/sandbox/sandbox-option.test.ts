import { policyIsSound, sandboxOption } from "@aftermath/agent-claude";
import type { SandboxPolicy } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";

/** C0 §2 "Reads": the adapter hands the policy's read lists to the SDK sandbox, and checks them. */

const policy: SandboxPolicy = {
  allowWrite: ["/work/repo"],
  denyWrite: ["/home/u/.claude"],
  denyRead: ["/home/u/.ssh", "/data"],
  allowRead: ["/data/attachments"],
};

test("sandboxOption forwards denyRead and allowRead to the SDK filesystem option", () => {
  const option = sandboxOption(policy);
  expect(option.filesystem?.denyRead).toEqual(policy.denyRead);
  expect(option.filesystem?.allowRead).toEqual(policy.allowRead);
  expect(option.filesystem?.allowWrite).toEqual(policy.allowWrite);
  expect(option.filesystem?.denyWrite).toEqual(policy.denyWrite);
});

test("policyIsSound accepts a well-formed policy", () => {
  expect(policyIsSound(policy)).toBe(true);
});

test.each([
  ["a relative denyRead entry", { ...policy, denyRead: ["relative/.ssh"] }],
  ["an empty denyRead entry", { ...policy, denyRead: [""] }],
  ["a relative allowRead entry", { ...policy, allowRead: ["data/attachments"] }],
  ["allowRead of /", { ...policy, allowRead: ["/"] }],
])("policyIsSound refuses %s", (_name, bad) => {
  expect(policyIsSound(bad)).toBe(false);
});
