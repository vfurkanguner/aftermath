import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { policyIsSound } from "@aftermath/agent-claude";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { physicalPath } from "../fs/physical-path.js";

/**
 * `vp run dev` puts the checkout's own `node_modules/.bin` on the server's PATH. That checkout is no
 * sound write root then (R9-7c), but a bot only reads it: its turn starts, with nothing writable.
 */
const path = vi.hoisted(() => ({ dirs: [] as string[] }));
vi.mock("../login-path.js", async (original) => ({ ...(await original<typeof import("../login-path.js")>()), childPathDirs: () => path.dirs }));

const { sandboxPolicyFor } = await import("./policy.js");

let R = "";
beforeAll(() => {
  // Not under a temp root: PATH dirs there are left out of the check. Vite's folder, since the cloud
  // image's tests run as a user who may not write in node_modules itself (infra/cloud-host/Dockerfile).
  const base = join(process.cwd(), "node_modules", ".vite");
  mkdirSync(base, { recursive: true });
  R = physicalPath(mkdtempSync(join(base, "read-only-policy-")));
  mkdirSync(join(R, "repo/node_modules/.bin"), { recursive: true });
  path.dirs = [join(R, "repo/node_modules/.bin")];
});
afterAll(() => {
  if (R !== "") rmSync(R, { recursive: true, force: true });
});

const policy = (readOnly: boolean) =>
  sandboxPolicyFor({ cwd: join(R, "repo"), readOnly, worktreeGitCommonDir: null, excluded: [], prefs: { extraWritePaths: [] }, home: join(R, "home"), accountConfigDirs: [join(R, "account")], dataDir: join(R, "data"), turnConfigDir: null, threadId: null, projectRoots: [join(R, "repo")] });

test("a writable turn in a project that is on the PATH is refused", () => {
  expect(policy(false)).toEqual({ ok: false, issue: { list: "allowWrite", index: 0, issue: "on-path" } });
});

test("a read-only turn there starts, with nothing writable and every read still denied", () => {
  const result = policy(true);
  if (!result.ok) throw new Error(JSON.stringify(result.issue));
  expect(result.policy.allowWrite).toEqual([]);
  expect(result.policy.allowUnixSockets ?? []).toEqual([]);
  expect(result.policy.denyRead).toEqual(expect.arrayContaining([join(R, "account"), join(R, "data")]));
  expect(policyIsSound(result.policy)).toBe(true);
});
