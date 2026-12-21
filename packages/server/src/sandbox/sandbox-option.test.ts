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

/*
 * AFT-597: a card's own test tooling opens unix sockets (tsx's IPC pipe under `$TMPDIR`, a dev
 * server's socket in the worktree). With no `allowUnixSockets` the CLI's seatbelt refused every
 * bind/connect (tsx: EPERM), so a test never ran. The policy's socket dirs reach the SDK option;
 * all sockets stay off (never docker.sock).
 */
const withSockets: SandboxPolicy = {
  ...policy,
  allowWrite: ["/work/repo", "/private/tmp"],
  allowUnixSockets: ["/work/repo", "/private/tmp/claude-501"],
};

test("sandboxOption lets unix sockets open under the policy's socket dirs only", () => {
  const option = sandboxOption(withSockets);
  expect(option.network?.allowUnixSockets).toEqual(["/work/repo", "/private/tmp/claude-501"]);
  expect(option.network?.allowAllUnixSockets).toBe(false);
  expect(policyIsSound(withSockets)).toBe(true);
});

test("sandboxOption opens no unix socket for a policy without socket dirs", () => {
  const option = sandboxOption(policy);
  expect(option.network?.allowUnixSockets).toBeUndefined();
  expect(option.network?.allowAllUnixSockets).toBe(false);
});

test.each([
  ["a socket dir of /", { ...withSockets, allowUnixSockets: ["/"] }],
  ["a relative socket dir", { ...withSockets, allowUnixSockets: ["work/repo"] }],
  ["a socket dir outside every write root", { ...withSockets, allowUnixSockets: ["/Users/u/.docker/run"] }],
  ["docker's socket dir", { ...withSockets, allowUnixSockets: ["/var/run"] }],
  ["a sibling that only shares a prefix", { ...withSockets, allowUnixSockets: ["/work/repo-other"] }],
])("policyIsSound refuses %s", (_name, bad) => {
  expect(policyIsSound(bad)).toBe(false);
});
