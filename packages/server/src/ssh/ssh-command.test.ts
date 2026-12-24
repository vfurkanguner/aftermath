import { describe, expect, test } from "vite-plus/test";
import { pairOfferOf, platformOf, scriptValues, startScript, installScript, uploadCommand } from "./bootstrap.js";
import { classifySshFailure, SAFE_ALIAS, sshDetail, sshExecArgs, sshTunnelArgs } from "./ssh-command.js";

describe("the ssh command line", () => {
  test("never prompts, never accepts a host key, never forwards the agent; the alias comes after --", () => {
    const args = sshExecArgs({ alias: "build" }, "sh -s");
    const opts = args.filter((_, i) => args[i - 1] === "-o");
    expect(opts).toEqual(expect.arrayContaining(["BatchMode=yes", "StrictHostKeyChecking=yes", "ForwardAgent=no", "ClearAllForwardings=yes"]));
    expect(args.slice(-3)).toEqual(["--", "build", "sh -s"]);
  });
  test("the tunnel forwards one loopback port to the remote's loopback, and fails if it cannot", () => {
    const args = sshTunnelArgs({ alias: "build", configFile: "/tmp/cfg" }, 50001, 41234);
    expect(args.slice(0, 2)).toEqual(["-F", "/tmp/cfg"]);
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args[args.indexOf("-L") + 1]).toBe("127.0.0.1:50001:127.0.0.1:41234");
    expect(args).not.toContain("ClearAllForwardings=yes");
  });
  test("the tunnel never joins the owner's ControlMaster (the forward would outlive it)", () => {
    const args = sshTunnelArgs({ alias: "build" }, 50001, 41234);
    const opts = args.filter((_, i) => args[i - 1] === "-o");
    expect(opts).toEqual(expect.arrayContaining(["ControlMaster=no", "ControlPath=none"]));
    // Before the alias: options after it would be the remote command.
    expect(args.indexOf("ControlPath=none")).toBeLessThan(args.indexOf("--"));
  });
  test("aliases that could be an option or shell are refused", () => {
    expect(SAFE_ALIAS.test("build.example")).toBe(true);
    expect(SAFE_ALIAS.test("-oProxyCommand=x")).toBe(false);
    expect(SAFE_ALIAS.test("a;b")).toBe(false);
  });
});

describe("what a failed ssh run means", () => {
  test("a changed host key", () => {
    const stderr = "@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n@@@@@@@@@@@\nHost key verification failed.\n";
    expect(classifySshFailure(255, stderr)).toBe("host-key-changed");
  });
  test("an unknown host key (StrictHostKeyChecking=yes)", () => {
    expect(classifySshFailure(255, "No ED25519 host key is known for build and you have requested strict checking.\nHost key verification failed.\n")).toBe("host-key-unknown");
  });
  test("keys refused vs. only a password or 2FA left", () => {
    expect(classifySshFailure(255, "ci@build: Permission denied (publickey,password).")).toBe("auth-failed");
    expect(classifySshFailure(255, "ci@build: Permission denied (password,keyboard-interactive).")).toBe("needs-input");
  });
  test("network failures", () => {
    expect(classifySshFailure(255, "ssh: Could not resolve hostname nowhere: nodename nor servname provided, or not known")).toBe("unreachable");
    expect(classifySshFailure(255, "ssh: connect to host 10.0.0.9 port 22: Connection refused")).toBe("unreachable");
    expect(classifySshFailure(255, "something else")).toBe("unreachable");
  });
  test("a remote command's own failure is not ssh's", () => {
    expect(classifySshFailure(11, "the download failed")).toBeUndefined();
  });
  test("the detail keeps the last meaningful lines", () => {
    expect(sshDetail("@@@@\nWarning: Permanently added 'x' to the list of known hosts.\nline one\nline two\n")).toBe("line one · line two");
  });
  test("a crash there is told by its message, not its stack", () => {
    const crash = [
      "node:internal/modules/esm/resolve:275",
      "    throw new ERR_MODULE_NOT_FOUND(",
      "          ^",
      "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ws'",
      "\u001b[90m    at packageResolve (node:internal/modules/esm/resolve:275:9)\u001b[39m",
      "    at ModuleJob._link (node:internal/modules/esm/module_job:182:49) {",
      "  code: 'ERR_MODULE_NOT_FOUND'",
      "}",
      "Node.js v22.24.0",
    ].join("\n");
    expect(sshDetail(crash)).toBe("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'ws'");
  });
});

describe("the remote scripts", () => {
  test("platforms with a server release", () => {
    expect(platformOf("Linux", "x86_64")).toBe("linux-x64");
    expect(platformOf("Linux", "aarch64")).toBe("linux-arm64");
    expect(platformOf("Darwin", "arm64")).toBe("darwin-arm64");
    expect(platformOf("FreeBSD", "amd64")).toBeUndefined();
    expect(platformOf("Linux", "armv7l")).toBeUndefined();
  });
  test("values and the pair offer are read from what the start step prints", () => {
    const out = 'noise\nAFTERMATH directPort=41234\nAFTERMATH-PAIR-BEGIN\n{\n  "state": "offer",\n  "link": "aftermath://server?h=x"\n}\nAFTERMATH-PAIR-END\n';
    expect(scriptValues(out).get("directPort")).toEqual(["41234"]);
    expect(pairOfferOf(out)).toEqual({ state: "offer", link: "aftermath://server?h=x" });
    expect(pairOfferOf("AFTERMATH-PAIR-BEGIN\nnot json\nAFTERMATH-PAIR-END")).toBeUndefined();
  });
  test("the server binds the remote's loopback only, on ports the OS picks", () => {
    const s = startScript("1.2.3");
    expect(s).toContain("AFTERMATH_DIRECT_HOST=127.0.0.1");
    expect(s).toContain('--public "127.0.0.1:$DP"');
    expect(s).toContain("V='1.2.3'");
  });
  test("install checks the SHA-256; unsafe values are refused before any script is made", () => {
    const sha = "a".repeat(64);
    expect(installScript("1.2.3", { kind: "url", url: "https://example.com/s.tar.gz", sha256: sha })).toContain(`SHA='${sha}'`);
    expect(() => installScript("1.2.3; rm -rf ~", { kind: "uploaded", sha256: sha })).toThrow();
    expect(() => installScript("1.2.3", { kind: "url", url: "https://x/'$(id)'", sha256: sha })).toThrow();
    expect(() => uploadCommand("$(id)")).toThrow();
  });
});
