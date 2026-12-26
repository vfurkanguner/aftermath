import { blockedHostsOf, policyIsSound, sandboxOption } from "@aftermath/agent-claude";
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

test("without allowed hosts the network is open; with them any other host is refused, never asked about", () => {
  expect(sandboxOption(policy).network).toMatchObject({ allowedDomains: ["*"], allowLocalBinding: true });
  expect(sandboxOption(policy).network?.strictAllowlist).toBeUndefined();
  const limited = sandboxOption({ ...policy, allowedHosts: ["pypi.org", "*.example.com"] }).network;
  expect(limited).toMatchObject({ allowedDomains: ["pypi.org", "*.example.com"], strictAllowlist: true, allowLocalBinding: true });
  // An empty list allows nothing: it never falls back to open.
  expect(sandboxOption({ ...policy, allowedHosts: [] }).network).toMatchObject({ allowedDomains: [], strictAllowlist: true });
});

const refusal = (host: string) => `deny network-outbound ${host} (host is not on the allow list)`;

test("blockedHostsOf reads the CLI's own refusals (its real frame), once per host", () => {
  const stderr = `<sandbox_violations>\n${refusal("evil.example.net:443")}\n${refusal("Evil.example.net:80")}\n${refusal("gitlab.com:443")}\n</sandbox_violations>`;
  expect(blockedHostsOf({ stdout: "npm=200", stderr, interrupted: false })).toEqual(["evil.example.net", "gitlab.com"]);
});

test("blockedHostsOf ignores what a command printed, other violations and other tools' results", () => {
  expect(blockedHostsOf({ stdout: refusal("fake.example.net:443"), stderr: "" })).toEqual([]);
  expect(blockedHostsOf({ stdout: "", stderr: "deny file-write-create /etc/x\ndeny network-outbound /private/var/run/x.sock" })).toEqual([]);
  expect(blockedHostsOf({ stdout: "", stderr: refusal("not_a_host!:443") })).toEqual([]);
  for (const other of [undefined, null, "text", [{ type: "text" }], { stderr: refusal("a.dev:1") }]) expect(blockedHostsOf(other)).toEqual([]);
});
