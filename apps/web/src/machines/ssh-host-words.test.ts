import { sshHostLabel } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { hashedNote, sshAction, sshCallFailureText, sshCanRemove, sshFailureText, sshRunsAsText, sshStateTone } from "./ssh-host-words";

describe("SSH host words", () => {
  test("AFT-647: how the server there runs, and why", () => {
    expect(sshRunsAsText({ mode: "service", manager: "systemd", note: "" })).toBe("Runs as a service: restarts on reboot (systemd user unit)");
    expect(sshRunsAsText({ mode: "until-restart", manager: "systemd", note: "linger refused, so it stops at logout" })).toBe(
      "Runs until the remote restarts (systemd user unit): linger refused, so it stops at logout",
    );
    expect(sshRunsAsText({ mode: "until-restart", manager: "none", note: "no systemd user session" })).toBe("Runs until the remote restarts (detached process): no systemd user session");
    expect(sshCanRemove({ machineId: "m1" })).toBe(true);
    expect(sshCanRemove({ machineId: null })).toBe(false);
  });
  test("the label: SSH · alias (user@host[:port])", () => {
    expect(sshHostLabel({ alias: "build", hostName: "build.example", user: "ci", port: 2222 })).toBe("SSH · build (ci@build.example:2222)");
    expect(sshHostLabel({ alias: "box", hostName: null, user: null, port: null })).toBe("SSH · box");
    expect(sshHostLabel({ alias: "box", hostName: null, user: "me", port: 22 })).toBe("SSH · box (me@box)");
  });
  test("states, tones and the row's action", () => {
    expect(sshStateTone({ state: "connected" })).toBe("success");
    expect(sshStateTone({ state: "failed" })).toBe("danger");
    expect(sshAction({ state: "not-connected" })).toBe("connect");
    expect(sshAction({ state: "failed" })).toBe("retry");
    expect(sshAction({ state: "connecting" })).toBeNull();
  });
  test("failures name the alias and carry ssh's detail", () => {
    expect(sshFailureText("build", { reason: "host-key-unknown", detail: "" })).toContain("ssh build");
    expect(sshFailureText("build", { reason: "host-key-changed", detail: "" })).toContain("CHANGED");
    expect(sshFailureText("build", { reason: "install-failed", detail: "the download failed" })).toContain("the download failed");
    expect(sshCallFailureText("build", undefined)).toContain("Couldn't reach it");
    // Unreachable carries its reason too, and drops the brackets when there is none.
    expect(sshFailureText("build", { reason: "unreachable", detail: "the tunnel did not open" })).toContain("(the tunnel did not open)");
    expect(sshFailureText("build", { reason: "unreachable", detail: "" })).toMatch(/timed out\.$/);
  });
  test("hashed known_hosts are said, not listed", () => {
    expect(hashedNote(0)).toBeNull();
    expect(hashedNote(3)).toContain("3 hosts");
  });
});
