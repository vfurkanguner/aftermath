import { describe, expect, test } from "vite-plus/test";
import { confineMuse, MUSE_DNS_RULE, musePolicy } from "./registry.js";

const policy = {
  allowWrite: ["/repo"],
  denyWrite: ["/repo/.aftermath"],
  denyRead: ["/home/me/.ssh"],
  allowRead: [],
};

describe("Muse in the registry", () => {
  test("a sandboxed turn's muse runs under seatbelt on macOS", () => {
    const confined = confineMuse(policy, "muse", ["acp"], "darwin");
    expect(confined).not.toBeNull();
    const [file, args] = confined!;
    expect(file).toBe("/usr/bin/sandbox-exec");
    expect(args.slice(-2)).toEqual(["muse", "acp"]);
    expect(String(args[1])).toContain('(subpath "/home/me/.ssh")');
  });

  test("a sandboxed muse may write only its runtime state, read only the other agents' skills, and reach only the DNS socket", () => {
    const opened = musePolicy(policy, "/home/me");
    expect(opened.allowWrite).toContain("/home/me/.local/share/muse/sessions");
    expect(opened.allowWrite).toContain("/home/me/.local/share/muse/session-admission-locks");
    expect(opened.allowWrite).toContain("/home/me/Library/Application Support/muse");
    // Never its skills, plugins, settings or trust list: nothing a later unsandboxed Muse would load.
    for (const rel of [".local/share/muse/skills", ".local/share/muse/plugins", ".config/muse/settings.json", ".config/muse/trust.json"]) {
      expect(opened.allowWrite.some((p) => `/home/me/${rel}`.startsWith(p))).toBe(false);
    }
    expect(opened.allowRead).toContain("/home/me/.codex/skills");
    // Muse's login: the login keychain file only, read only; the rest of ~/Library/Keychains stays denied.
    expect(opened.allowRead).toContain("/home/me/Library/Keychains/login.keychain-db");
    expect(opened.allowRead.some((p) => p === "/home/me/Library/Keychains" || p === "/home/me/.codex")).toBe(false);
    expect(opened.allowWrite.some((p) => p.includes("Keychains"))).toBe(false);
    expect(opened.denyRead).toEqual(policy.denyRead);
    expect(opened.denyWrite).toEqual(policy.denyWrite);
    const [, args] = confineMuse(policy, "muse", ["acp"], "darwin", "/home/me")!;
    const profile = String(args[1]);
    // The DNS re-open comes after the suite's unix-socket deny, so it wins only for that socket.
    expect(profile.lastIndexOf(MUSE_DNS_RULE)).toBeGreaterThan(profile.indexOf("(deny network-outbound (remote unix-socket))"));
  });

  test("a platform that cannot confine refuses the sandboxed turn (null)", () => {
    expect(confineMuse(policy, "muse", ["acp"], "win32")).toBeNull();
  });
});
