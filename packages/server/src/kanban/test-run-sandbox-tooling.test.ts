import type { SandboxPolicy } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { sandboxedChildEnv, sandboxedDoctorVerdict, seatbeltProfile } from "./test-run.js";

/*
 * AFT-597: a card's sandbox let its project's own test tooling run.
 * - broworks' API-only e2e (one engine-less target, no browser) was refused in a sandboxed Test run:
 *   the browser gate failed closed when `e2e doctor` named zero browsers.
 * - jest's watchman crashed in a sandboxed check (`posix_spawnp: Operation not permitted`).
 * - The suite profile denied every unix-socket connect, the worktree's own included.
 */

/** An `e2e doctor --json` report (doctor-1) with these targets and browser checks. */
const doctor = (targets: ReadonlyArray<Record<string, string>>, browsers: ReadonlyArray<string> = []): string =>
  JSON.stringify({
    schemaVersion: "doctor-1",
    version: "0.26.1",
    ok: true,
    checks: [
      { id: "node", status: "pass", message: "Node.js 26.8.1" },
      { id: "config", status: "pass", path: "/w/e2e.config.ts", targets },
      ...browsers.map((b) => ({ id: "browser", status: "pass", target: "web", message: `${b} is installed` })),
    ],
  });

describe("sandboxedDoctorVerdict", () => {
  const webkitOnly = ["webkit"];

  test("an API-only project (every target engine-less) runs sandboxed with no browser named", () => {
    expect(sandboxedDoctorVerdict(doctor([{ name: "api", platform: "api" }]), webkitOnly)).toBe("ok");
  });

  test("a web target with an engine and no browser named still fails closed", () => {
    const out = doctor([
      { name: "api", platform: "api" },
      { name: "web", platform: "web", engine: "playwright" },
    ]);
    expect(sandboxedDoctorVerdict(out, webkitOnly)).toBe("browser");
  });

  test("a report naming no targets (older e2e, failed config) fails closed with no browser named", () => {
    const out = JSON.stringify({ schemaVersion: "doctor-1", version: "0.25.0", ok: true, checks: [] });
    expect(sandboxedDoctorVerdict(out, webkitOnly)).toBe("browser");
    const failed = JSON.stringify({
      schemaVersion: "doctor-1",
      version: "0.26.1",
      ok: false,
      checks: [{ id: "config", status: "fail", targets: [{ name: "api", platform: "api" }] }],
    });
    expect(sandboxedDoctorVerdict(failed, webkitOnly)).toBe("browser");
  });

  test("WebKit is allowed and any other browser refused, as before", () => {
    const web = [{ name: "web", platform: "web", engine: "playwright" }];
    expect(sandboxedDoctorVerdict(doctor(web, ["webkit"]), webkitOnly)).toBe("ok");
    expect(sandboxedDoctorVerdict(doctor(web, ["chromium"]), webkitOnly)).toBe("browser");
    expect(sandboxedDoctorVerdict(doctor([{ name: "api", platform: "api" }], ["chromium"]), webkitOnly)).toBe("browser");
  });

  test("output that is not a doctor report is a doctor failure", () => {
    expect(sandboxedDoctorVerdict("not json", webkitOnly)).toBe("doctor-failed");
  });
});

test("a sandboxed suite or check turns watchman off so jest uses its node crawler", () => {
  const env = sandboxedChildEnv("/nonexistent-dir-for-test", { CI: "1" });
  expect(env["WATCHMAN_SOCK"]).toBe("/dev/null/watchman");
  expect(env["CI"]).toBe("1");
});

describe("seatbeltProfile: unix sockets", () => {
  const base: SandboxPolicy = { allowWrite: ["/w/repo", "/private/tmp"], denyWrite: [], denyRead: [], allowRead: [] };

  test("connects re-open under the policy's socket dirs only, after the blanket deny", () => {
    const profile = seatbeltProfile({ ...base, allowUnixSockets: ["/w/repo", "/private/tmp/claude-501"] });
    const deny = profile.indexOf("(deny network-outbound (remote unix-socket))");
    const allow = profile.indexOf(
      '(allow network-outbound (remote unix-socket (subpath "/w/repo") (subpath "/private/tmp/claude-501")))',
    );
    expect(deny).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(deny);
    expect(profile).not.toContain("docker");
  });

  test("a policy without socket dirs keeps every unix-socket connect denied", () => {
    expect(seatbeltProfile(base)).not.toContain("(allow network-outbound (remote unix-socket");
  });
});
