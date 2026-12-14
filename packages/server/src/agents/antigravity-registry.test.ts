import { describe, expect, test } from "vite-plus/test";
import { READ_DENIED_HOME_PATHS } from "../sandbox/policy.js";
import { antigravitySignInOf, confineAntigravity } from "./registry.js";

const policy = {
  allowWrite: ["/repo"],
  denyWrite: ["/repo/.aftermath", "/home/me/.gemini", "/home/me/.codex"],
  denyRead: ["/home/me/.ssh", "/home/me/.gemini", "/home/me/.gemini/oauth_creds.json"],
  allowRead: [],
};

describe("Antigravity in the registry", () => {
  test("a sandboxed turn's agy runs under seatbelt with its own ~/.gemini open, and nothing else", () => {
    const confined = confineAntigravity(policy, "agy", ["acp"], "darwin", "/home/me");
    expect(confined).not.toBeNull();
    const [file, args] = confined!;
    expect(file).toBe("/usr/bin/sandbox-exec");
    expect(args.slice(-2)).toEqual(["agy", "acp"]);
    const profile = String(args[1]);
    expect(profile).toContain('(subpath "/home/me/.ssh")');
    expect(profile).toContain('(subpath "/home/me/.codex")');
    expect(profile).toContain('(subpath "/repo/.aftermath")');
    // ~/.gemini is writable for agy itself and no longer denied.
    expect(profile).not.toMatch(/deny file-read\*[^)]*"\/home\/me\/\.gemini"/);
    expect(profile).toMatch(/allow file-write\*[^\n]*"\/home\/me\/\.gemini"/);
  });

  test("Linux confines with bubblewrap; other platforms cannot (the turn is refused)", () => {
    expect(confineAntigravity(policy, "agy", ["acp"], "linux", "/home/me")?.[0]).toBe("/usr/bin/bwrap");
    expect(confineAntigravity(policy, "agy", ["acp"], "win32", "/home/me")).toBeNull();
  });

  test("every other sandbox denies reading ~/.gemini (the Gemini CLI's OAuth login lives there)", () => {
    expect(READ_DENIED_HOME_PATHS).toContain(".gemini");
  });

  test("an account's sealed sign-in: a key, a Vertex project, or agy's own Google login", () => {
    expect(antigravitySignInOf(null)).toEqual({ method: "google" });
    expect(antigravitySignInOf("not json")).toEqual({ method: "google" });
    expect(antigravitySignInOf(JSON.stringify({ method: "gemini-api-key", apiKey: "k" }))).toEqual({ method: "gemini-api-key", apiKey: "k" });
    expect(antigravitySignInOf(JSON.stringify({ method: "vertex", project: "p", location: "l" }))).toEqual({
      method: "vertex",
      project: "p",
      location: "l",
      apiKey: null,
    });
  });
});
