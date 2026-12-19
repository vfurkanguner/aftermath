import type { SandboxPolicy } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { physicalPath } from "../fs/physical-path.js";
import { sandboxedChildEnv, sandboxedDoctorVerdict, seatbeltProfile, socketDirRegex, suiteTempEnv } from "./test-run.js";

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

  test("connects re-open under the policy's socket dirs only, after the blanket deny, one rule per filter", () => {
    const profile = seatbeltProfile({ ...base, allowUnixSockets: ["/w/repo", "/private/tmp/claude-501"] });
    const lines = profile.split("\n");
    const deny = lines.indexOf("(deny network-outbound (remote unix-socket))");
    // AFT-597, measured: the filters of one `(remote unix-socket ...)` are not alternatives, so a
    // rule listing several dirs re-opened none of them. Each filter is its own rule.
    const allows = lines.filter((l) => l.startsWith("(allow network-outbound (remote unix-socket"));
    expect(allows).toEqual([
      '(allow network-outbound (remote unix-socket (subpath "/w/repo")))',
      '(allow network-outbound (remote unix-socket (path-regex #"^/w/repo/")))',
      '(allow network-outbound (remote unix-socket (subpath "/private/tmp/claude-501")))',
      '(allow network-outbound (remote unix-socket (path-regex #"^(/System/Volumes/Data)?/private/tmp/claude-501/")))',
    ]);
    expect(deny).toBeGreaterThan(-1);
    for (const allow of allows) expect(lines.indexOf(allow)).toBeGreaterThan(deny);
    expect(profile).not.toContain("docker");
  });

  test("a policy without socket dirs keeps every unix-socket connect denied", () => {
    expect(seatbeltProfile(base)).not.toContain("(allow network-outbound (remote unix-socket");
  });
});

test("a symlinked socket dir is allowed in the suite profile by its real path too", () => {
  const dir = physicalPath(mkdtempSync(join(tmpdir(), "aft597-")));
  try {
    symlinkSync(join(dir), join(dir, "..", `${dir.split("/").pop()}-link`));
    const link = `${dir}-link`;
    const profile = seatbeltProfile({ allowWrite: [link], denyWrite: [], denyRead: [], allowRead: [], allowUnixSockets: [link] });
    for (const p of [link, dir]) {
      expect(profile).toContain(`(allow network-outbound (remote unix-socket (subpath "${p}")))`);
      expect(profile).toContain(`(allow network-outbound (remote unix-socket ${socketDirRegex(p)}))`);
    }
    rmSync(link);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * AFT-597 review: a sandboxed suite inherited the server's `TMPDIR` (`/var/folders/…/T`), no socket
 * dir, so tsx's IPC pipe under it still failed in the Test stage. It now gets the CLI's sandbox
 * temp dir, when the policy lets sockets open there.
 */
describe("suiteTempEnv", () => {
  const policy = (sockets: ReadonlyArray<string>): SandboxPolicy => ({
    allowWrite: ["/w/repo", "/private/tmp"],
    denyWrite: [],
    denyRead: [],
    allowRead: [],
    allowUnixSockets: sockets,
  });

  test.runIf(process.platform === "darwin")("points TMPDIR at the CLI's sandbox temp dir when it is a socket dir", () => {
    const uid = process.getuid?.() ?? 501;
    expect(suiteTempEnv(policy(["/w/repo", `/private/tmp/claude-${uid}`]), "darwin", uid)).toEqual({
      TMPDIR: `/private/tmp/claude-${uid}`,
    });
  });

  test("leaves TMPDIR alone when the policy names no such dir, or off macOS", () => {
    expect(suiteTempEnv(policy(["/w/repo"]), "darwin", 501)).toEqual({});
    expect(suiteTempEnv(policy(["/w/repo", "/private/tmp/claude-501"]), "linux", 501)).toEqual({});
  });
});

/*
 * AFT-597, measured in the Test stage: a `subpath` alone did not re-open a connect to
 * `/private/tmp/claude-<uid>/x.sock`; each socket dir also gets an anchored `path-regex`.
 */
describe("socketDirRegex", () => {
  const matches = (dir: string, path: string): boolean => {
    const body = /^\(path-regex #"(.*)"\)$/.exec(socketDirRegex(dir))![1]!;
    return new RegExp(body.replaceAll('\\"', '"')).test(path);
  };

  test("matches what is under the dir, in both spellings of the firmlinked /private", () => {
    expect(matches("/private/tmp/claude-501", "/private/tmp/claude-501/tsx-501/1.pipe")).toBe(true);
    expect(matches("/private/tmp/claude-501", "/System/Volumes/Data/private/tmp/claude-501/x.sock")).toBe(true);
  });

  test("never the dir's parent, a sibling sharing its prefix, or another place", () => {
    expect(matches("/private/tmp/claude-501", "/private/tmp/x.sock")).toBe(false);
    expect(matches("/private/tmp/claude-501", "/private/tmp/claude-5010/x.sock")).toBe(false);
    expect(matches("/private/tmp/claude-501", "/Users/u/.docker/run/docker.sock")).toBe(false);
    expect(matches("/w/repo.x", "/w/repoAx/s.sock")).toBe(false);
  });
});
