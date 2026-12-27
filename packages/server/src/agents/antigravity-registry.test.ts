import { describe, expect, test } from "vite-plus/test";
import { READ_DENIED_HOME_PATHS } from "../sandbox/policy.js";
import { atOrUnder, bwrapArgs } from "../sandbox/suite-sandbox.js";
import { antigravityPolicy, antigravitySignInOf, confineAntigravity, DNS_RULE } from "./registry.js";

const policy = {
  allowWrite: ["/repo"],
  denyWrite: ["/repo/.aftermath", "/home/me/.gemini", "/home/me/.codex"],
  denyRead: ["/home/me/.ssh", "/home/me/.gemini", "/home/me/.gemini/oauth_creds.json"],
  allowRead: [],
};

describe("Antigravity in the registry", () => {
  test("a sandboxed turn's agy runs under seatbelt", () => {
    const confined = confineAntigravity(policy, "agy", ["acp"], "darwin", "/home/me");
    expect(confined).not.toBeNull();
    const [file, args] = confined!;
    expect(file).toBe("/usr/bin/sandbox-exec");
    expect(args.slice(-2)).toEqual(["agy", "acp"]);
    const profile = String(args[1]);
    expect(profile).toContain('(subpath "/home/me/.ssh")');
    expect(profile).toContain('(subpath "/home/me/.codex")');
    expect(profile).toContain('(subpath "/repo/.aftermath")');
  });

  test("agy (and every command it runs) reads only its own folders of ~/.gemini and writes only its runtime state", () => {
    const p = antigravityPolicy(policy, "/home/me");
    // The profile's semantics: a read is refused under a read deny unless re-opened; a write is
    // allowed only under a write root and outside every write deny.
    const canRead = (path: string) => !p.denyRead.some((d) => atOrUnder(path, d)) || p.allowRead.some((a) => atOrUnder(path, a));
    const canWrite = (path: string) => p.allowWrite.some((w) => atOrUnder(path, w)) && !p.denyWrite.some((d) => atOrUnder(path, d));
    const g = "/home/me/.gemini";
    // Credentials and the config a later unsandboxed agy or Gemini CLI would honour: never read.
    for (const path of [`${g}/oauth_creds.json`, `${g}/settings.json`, `${g}/GEMINI.md`, `${g}/extensions/x`, "/home/me/.ssh/id_ed25519"]) {
      expect(canRead(path), path).toBe(false);
    }
    // agy's own folders: read, so it can start.
    for (const path of [`${g}/antigravity-cli/skills/a`, `${g}/config/mcp_config.json`, `${g}/config/rules/r.md`]) {
      expect(canRead(path), path).toBe(true);
    }
    // Writes: its log and history only; never settings, rules, skills, hooks, plugins or MCP config.
    for (const path of [`${g}/antigravity-cli/log/acp-1.log`, `${g}/antigravity-cli/conversations/c.json`, "/repo/src/a.ts"]) {
      expect(canWrite(path), path).toBe(true);
    }
    for (const path of [
      `${g}/oauth_creds.json`,
      `${g}/settings.json`,
      `${g}/GEMINI.md`,
      `${g}/AGENTS.md`,
      `${g}/config/mcp_config.json`,
      `${g}/config/config.json`,
      `${g}/config/rules/r.md`,
      `${g}/config/skills.json`,
      `${g}/antigravity-cli/skills/s/SKILL.md`,
      `${g}/antigravity-cli/settings.json`,
      `${g}/hooks/h.sh`,
      "/repo/.aftermath/x",
      "/home/me/.codex/auth.json",
    ]) {
      expect(canWrite(path), path).toBe(false);
    }
  });

  test("a sandboxed agy finds its Google login: the login keychain file and the marker's presence, nothing more", () => {
    const denied = { ...policy, denyRead: [...policy.denyRead, "/home/me/Library/Keychains"] };
    const p = antigravityPolicy(denied, "/home/me");
    const keychains = p.allowRead.filter((path) => path.includes("Keychains"));
    // Its real path is there too (macOS resolves `/home`).
    expect(keychains[0]).toBe("/home/me/Library/Keychains/login.keychain-db");
    expect(keychains.every((path) => path.endsWith("/home/me/Library/Keychains/login.keychain-db"))).toBe(true);
    expect(p.allowWrite.some((path) => path.includes("Keychains"))).toBe(false);
    expect(p.allowRead.some((path) => path.includes("unified-session"))).toBe(false);
    const profile = String(confineAntigravity(denied, "agy", ["acp"], "darwin", "/home/me")![1][1]);
    // Seatbelt's last matching rule wins, so the marker's comes after the read denies.
    expect(profile.trimEnd().split("\n").at(-1)).toMatch(/^\(allow file-read-metadata \(literal "\/home\/me\/\.gemini\/antigravity-unified-session"\)/);
    expect(profile).toContain(DNS_RULE);
    // Another agent's sandbox opens neither.
    expect(denied.allowRead).toEqual([]);
  });

  test("under bubblewrap agy's log and history stay writable, and the rest of ~/.gemini read-only or hidden", () => {
    const args = bwrapArgs(antigravityPolicy(policy, "/home/me"), () => "dir", () => undefined);
    // bubblewrap's semantics: the last mount at or above a path decides what it is.
    const mounts: Array<[flag: string, target: string]> = [];
    for (let i = 0; i < args.length; i++) {
      const flag = args[i]!;
      if (flag === "--tmpfs") mounts.push([flag, args[i + 1]!]);
      else if (flag === "--bind-try" || flag === "--ro-bind-try" || flag === "--ro-bind") mounts.push([flag, args[i + 2]!]);
    }
    const mountOf = (path: string) => mounts.filter(([, target]) => atOrUnder(path, target)).at(-1)?.[0];
    const g = "/home/me/.gemini";
    for (const path of [`${g}/antigravity-cli/log/acp-1.log`, `${g}/antigravity-cli/conversations/c.json`, "/repo/src/a.ts"]) {
      expect(mountOf(path), path).toBe("--bind-try");
    }
    for (const path of [`${g}/antigravity-cli/settings.json`, `${g}/config/mcp_config.json`]) {
      expect(mountOf(path), path).toBe("--ro-bind-try");
    }
    expect(mountOf(`${g}/oauth_creds.json`)).toBe("--tmpfs");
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
