import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxPolicy } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { suiteSandboxFor } from "../kanban/test-run.js";
import { BWRAP, bwrapArgs, sandboxBrowsersFor, sandboxedArgv } from "./suite-sandbox.js";

/**
 * Cloud 1: a sandboxed suite runs under seatbelt on macOS and bubblewrap on Linux, with the same
 * policy: the worktree writable, config and credential dirs denied.
 */

const policy: SandboxPolicy = {
  allowWrite: ["/work/tree", "/tmp"],
  denyWrite: ["/work/tree/.claude", "/home/u/.claude"],
  denyRead: ["/home/u/.ssh", "/home/u/.netrc", "/data", "/home/u/.missing"],
  allowRead: ["/data/attachments/t1", "/elsewhere"],
};
const kinds: Record<string, "dir" | "file" | "missing"> = {
  "/home/u/.ssh": "dir",
  "/home/u/.netrc": "file",
  "/data": "dir",
  "/home/u/.missing": "missing",
};
const kindOf = (path: string) => kinds[path] ?? "missing";

/** The `[flag, ...operands]` groups of an argv, in order. */
const groups = (args: ReadonlyArray<string>): string[][] => {
  const out: string[][] = [];
  for (const arg of args) {
    if (arg.startsWith("--")) out.push([arg]);
    else out.at(-1)?.push(arg);
  }
  return out;
};
const indexOf = (args: ReadonlyArray<string>, group: ReadonlyArray<string>) =>
  groups(args).findIndex((g) => g.length === group.length && g.every((v, i) => v === group[i]));

describe("suiteSandboxFor: the platform switch", () => {
  test("macOS keeps its seatbelt profile", () => {
    const sandbox = suiteSandboxFor(policy, "darwin");
    expect(sandbox.kind).toBe("seatbelt");
    if (sandbox.kind === "seatbelt") expect(sandbox.profile).toContain("(deny file-write*)");
  });

  test("Linux runs the same policy under bubblewrap", () => {
    const sandbox = suiteSandboxFor(policy, "linux");
    expect(sandbox.kind).toBe("bwrap");
  });
});

describe("bwrapArgs", () => {
  const args = bwrapArgs(policy, kindOf);

  test("the file system is read-only, with fresh /dev and /proc, /run emptied, and its own pid namespace", () => {
    expect(indexOf(args, ["--ro-bind", "/", "/"])).toBeGreaterThanOrEqual(0);
    expect(indexOf(args, ["--dev", "/dev"])).toBeGreaterThan(indexOf(args, ["--ro-bind", "/", "/"]));
    expect(indexOf(args, ["--proc", "/proc"])).toBeGreaterThanOrEqual(0);
    expect(indexOf(args, ["--tmpfs", "/run"])).toBeGreaterThanOrEqual(0);
    expect(args).toContain("--unshare-pid");
    expect(args).toContain("--die-with-parent");
    // The network stays: the suite reaches the app it started.
    expect(args).not.toContain("--unshare-net");
    expect(args).not.toContain("--unshare-all");
  });

  test("the write roots are writable, and the write denials bound read-only after them", () => {
    const work = indexOf(args, ["--bind-try", "/work/tree", "/work/tree"]);
    const claude = indexOf(args, ["--ro-bind-try", "/work/tree/.claude", "/work/tree/.claude"]);
    expect(work).toBeGreaterThan(indexOf(args, ["--ro-bind", "/", "/"]));
    expect(claude).toBeGreaterThan(work);
    expect(indexOf(args, ["--bind-try", "/tmp", "/tmp"])).toBeGreaterThanOrEqual(0);
  });

  test("a denied folder is an empty tmpfs, a denied file is /dev/null, a missing one is skipped", () => {
    expect(indexOf(args, ["--tmpfs", "/home/u/.ssh"])).toBeGreaterThanOrEqual(0);
    expect(indexOf(args, ["--tmpfs", "/data"])).toBeGreaterThanOrEqual(0);
    expect(indexOf(args, ["--ro-bind", "/dev/null", "/home/u/.netrc"])).toBeGreaterThanOrEqual(0);
    expect(args).not.toContain("/home/u/.missing");
  });

  test("allowRead re-opens only what lies inside a denial, read-only unless writable, after the denial", () => {
    const reopened = indexOf(args, ["--ro-bind-try", "/data/attachments/t1", "/data/attachments/t1"]);
    expect(reopened).toBeGreaterThan(indexOf(args, ["--tmpfs", "/data"]));
    // Not inside a denial: nothing to re-open.
    expect(args).not.toContain("/elsewhere");
  });

  test("a re-opened path that is a write root is writable again; a write denial inside it stays read-only", () => {
    const p: SandboxPolicy = {
      allowWrite: ["/home/u/cfg"],
      denyWrite: ["/home/u/cfg/skills/hooks"],
      denyRead: ["/home/u/cfg"],
      allowRead: ["/home/u/cfg/skills"],
    };
    const a = bwrapArgs(p, () => "dir");
    const reopened = indexOf(a, ["--bind-try", "/home/u/cfg/skills", "/home/u/cfg/skills"]);
    expect(reopened).toBeGreaterThan(indexOf(a, ["--tmpfs", "/home/u/cfg"]));
    const groupsOf = groups(a);
    const lastDeny = groupsOf.map((g, i) => (g[0] === "--ro-bind-try" && g[1] === "/home/u/cfg/skills/hooks" ? i : -1)).filter((i) => i >= 0).at(-1);
    expect(lastDeny).toBeGreaterThan(reopened);
  });

  test("a write root inside a read-only re-opened path is bound writable again, after the re-open", () => {
    const p: SandboxPolicy = {
      allowWrite: ["/w", "/home/u/.gemini/agy/log"],
      denyWrite: [],
      denyRead: ["/home/u/.gemini"],
      allowRead: ["/home/u/.gemini/agy"],
    };
    const a = bwrapArgs(p, () => "dir");
    const reopened = indexOf(a, ["--ro-bind-try", "/home/u/.gemini/agy", "/home/u/.gemini/agy"]);
    expect(reopened).toBeGreaterThan(indexOf(a, ["--tmpfs", "/home/u/.gemini"]));
    const binds = groups(a).map((g, i) => (g[0] === "--bind-try" && g[1] === "/home/u/.gemini/agy/log" ? i : -1)).filter((i) => i >= 0);
    expect(binds.at(-1)).toBeGreaterThan(reopened);
  });

  test("a write denial inside a denied folder that is not re-opened is not bound again (it would show its contents)", () => {
    const p: SandboxPolicy = { allowWrite: ["/w"], denyWrite: ["/data"], denyRead: ["/data"], allowRead: [] };
    const a = bwrapArgs(p, () => "dir");
    const binds = groups(a).filter((g) => g[1] === "/data");
    expect(binds.map((g) => g[0])).toEqual(["--ro-bind-try", "--tmpfs"]);
  });
});

describe("DNS under an emptied /run", () => {
  const p: SandboxPolicy = { allowWrite: ["/w"], denyWrite: [], denyRead: [], allowRead: [] };
  test("systemd-resolved's stub (resolv.conf pointing into /run) is bound back read-only, after /run is emptied", () => {
    const a = bwrapArgs(p, () => "dir", (path) => (path === "/etc/resolv.conf" ? "/run/systemd/resolve/stub-resolv.conf" : path));
    const bound = indexOf(a, ["--ro-bind-try", "/run/systemd/resolve/stub-resolv.conf", "/run/systemd/resolve/stub-resolv.conf"]);
    expect(bound).toBeGreaterThan(indexOf(a, ["--tmpfs", "/run"]));
  });
  test("a plain resolv.conf (Docker's bind mount) needs nothing", () => {
    const a = bwrapArgs(p, () => "dir", (path) => path);
    expect(a.filter((x) => x.includes("resolv"))).toEqual([]);
  });
});

describe("sandboxedArgv", () => {
  test("no sandbox: the shell itself", () => {
    expect(sandboxedArgv(undefined, "/bin/sh", ["-c", "x"])).toEqual(["/bin/sh", ["-c", "x"]]);
  });
  test("seatbelt: sandbox-exec with the profile", () => {
    expect(sandboxedArgv({ kind: "seatbelt", profile: "(version 1)" }, "/bin/sh", ["-c", "x"])).toEqual([
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)", "/bin/sh", "-c", "x"],
    ]);
  });
  test("bubblewrap: its arguments, then `--` and the shell", () => {
    expect(sandboxedArgv({ kind: "bwrap", args: ["--ro-bind", "/", "/"] }, "/bin/sh", ["-c", "x"])).toEqual([
      BWRAP,
      ["--ro-bind", "/", "/", "--", "/bin/sh", "-c", "x"],
    ]);
  });
});

describe("sandboxBrowsersFor", () => {
  test("macOS: WebKit only (ruling K-R13); Linux: Chromium or WebKit", () => {
    expect(sandboxBrowsersFor("darwin")).toEqual(["webkit"]);
    expect(sandboxBrowsersFor("linux")).toEqual(["chromium", "webkit"]);
  });
});

// ---------------------------------------------------------------------------------------------
// The real bubblewrap (Linux hosts with unprivileged user namespaces; skipped elsewhere).
// ---------------------------------------------------------------------------------------------

const canBwrap =
  process.platform === "linux" && existsSync(BWRAP) && spawnSync(BWRAP, ["--ro-bind", "/", "/", "--", "/bin/true"]).status === 0;

describe.skipIf(!canBwrap)("the policy under the real bwrap", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bwrap-policy-")));
  const work = join(root, "work");
  const secret = join(root, "secret");
  const config = join(work, ".claude");
  mkdirSync(config, { recursive: true });
  mkdirSync(join(secret, "open"), { recursive: true });
  writeFileSync(join(secret, "key"), "s3cret");
  writeFileSync(join(secret, "open", "note"), "visible");
  const outside = join(root, "outside");
  mkdirSync(outside);
  const p: SandboxPolicy = { allowWrite: [work], denyWrite: [config], denyRead: [secret], allowRead: [join(secret, "open")] };
  const run = (cmd: string) => {
    const [file, argv] = sandboxedArgv({ kind: "bwrap", args: bwrapArgs(p) }, "/bin/sh", ["-c", cmd]);
    return spawnSync(file, argv, { cwd: work, encoding: "utf8" });
  };

  test("the worktree is writable", () => {
    expect(run("echo ok > made && cat made").stdout.trim()).toBe("ok");
  });
  test("outside the write roots, writes fail", () => {
    expect(run(`echo x > ${outside}/f`).status).not.toBe(0);
  });
  test("the config dir inside the worktree is read-only", () => {
    expect(run(`echo x > ${config}/settings.json`).status).not.toBe(0);
  });
  test("a denied folder reads as empty, a re-opened one inside it reads", () => {
    expect(run(`cat ${secret}/key`).status).not.toBe(0);
    expect(run(`cat ${secret}/open/note`).stdout.trim()).toBe("visible");
  });
  test("git runs (suites build temp repos)", () => {
    const r = run("git init -q repo && cd repo && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m x && git rev-parse HEAD");
    expect(r.status, r.stderr).toBe(0);
  });
});

/** A background job while the project's allowed hosts are on: its own loopback, nothing else. A suite's network stays open. */
describe("localOnly", () => {
  const limited: SandboxPolicy = { ...policy, allowedHosts: ["pypi.org"] };
  const outbound = (profile: string) => profile.split("\n").filter((l) => l.includes("network-outbound"));

  test("Linux: a network namespace of its own", () => {
    expect(suiteSandboxFor(limited, "linux", true)).toMatchObject({ args: expect.arrayContaining(["--unshare-net"]) });
    expect(suiteSandboxFor(limited, "linux")).toEqual(suiteSandboxFor(policy, "linux"));
    expect(JSON.stringify(suiteSandboxFor(limited, "linux"))).not.toContain("--unshare-net");
  });

  test("macOS: outbound denied, then localhost and the policy's socket dirs re-opened", () => {
    const at = suiteSandboxFor({ ...limited, allowUnixSockets: ["/tmp"] }, "darwin", true);
    const rules = at.kind === "seatbelt" ? outbound(at.profile) : [];
    const deny = rules.indexOf("(deny network-outbound)");
    expect(deny).toBeGreaterThanOrEqual(0);
    expect(rules[deny + 1]).toBe('(allow network-outbound (remote ip "localhost:*"))');
    expect(rules.slice(deny + 2).every((r) => r.startsWith("(allow network-outbound (remote unix-socket"))).toBe(true);
    expect(rules.length).toBeGreaterThan(deny + 2);
    expect(suiteSandboxFor(limited, "darwin")).toEqual(suiteSandboxFor(policy, "darwin"));
  });

  test.skipIf(process.platform !== "linux" || !existsSync(BWRAP))("Linux: such a job reaches its own loopback and no other interface", () => {
    const box = suiteSandboxFor({ allowWrite: ["/tmp"], denyWrite: [], denyRead: [], allowRead: [] }, "linux", true);
    const [file, argv] = sandboxedArgv(box, "/bin/sh", ["-c", "tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' '"]);
    const run = spawnSync(file, argv, { encoding: "utf8" });
    expect(run.stderr).toBe("");
    expect(run.stdout.trim().split("\n")).toEqual(["lo"]);
  });
});
