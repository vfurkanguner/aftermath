import { MORE_AGENTS, type MoreAgent } from "@aftermath/contracts";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { BWRAP } from "../sandbox/suite-sandbox.js";
import { confineMoreAgent, moreAgentPolicy } from "./registry.js";

const policy = { allowWrite: ["/repo"], denyWrite: ["/repo/.aftermath"], denyRead: ["/home/me/.ssh"], allowRead: [] };

describe("the further agents in the registry", () => {
  test("a sandboxed one reads its own login only, and never writes its settings", () => {
    const own: Readonly<Record<MoreAgent, string>> = {
      opencode: ".local/share/opencode",
      copilot: ".copilot/",
      cursor: ".cursor/",
      grok: ".grok/",
      kiro: "kiro",
      pi: ".pi/",
    };
    for (const id of MORE_AGENTS) {
      const opened = moreAgentPolicy(id, policy, "/home/me");
      expect(opened.denyRead).toEqual(policy.denyRead);
      expect(opened.denyWrite).toEqual(policy.denyWrite);
      for (const other of MORE_AGENTS) {
        if (other !== id) expect(opened.allowRead.some((p) => p.includes(own[other]))).toBe(false);
      }
      expect(opened.allowWrite.some((p) => /config|settings\.json$/.test(p))).toBe(false);
    }
  });

  test("a platform that cannot confine refuses the sandboxed turn (null)", () => {
    expect(confineMoreAgent("grok", policy, "grok", ["agent"], "win32", "/home/me")).toBeNull();
  });
});

const canBwrap =
  process.platform === "linux" && existsSync(BWRAP) && spawnSync(BWRAP, ["--ro-bind", "/", "/", "--", "/bin/true"]).status === 0;

describe.skipIf(!canBwrap)("under the real bwrap", () => {
  const boxed = (id: MoreAgent, files: Readonly<Record<string, string>> = {}) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "more-agent-")));
    const home = join(root, "home");
    const cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    for (const [rel, content] of Object.entries(files)) {
      mkdirSync(dirname(join(home, rel)), { recursive: true });
      writeFileSync(join(home, rel), content);
    }
    const run = (cmd: string) => {
      const [file, args] = confineMoreAgent(id, { allowWrite: [cwd], denyWrite: [], denyRead: [], allowRead: [] }, "/bin/sh", ["-c", cmd], "linux", home)!;
      return spawnSync(file, [...args], { cwd, encoding: "utf8" });
    };
    return { home, run };
  };

  test("its locks work and vanish; its settings stay as they were; its sessions and login are kept", () => {
    const { home, run } = boxed("pi", { ".pi/agent/settings.json": "mine", ".pi/agent/auth.json": "old" });
    const pi = `${home}/.pi/agent`;
    const r = run(`mkdir ${pi}/trust.json.lock && echo s > ${pi}/sessions/one && echo new > ${pi}/auth.json`);
    expect(r.status, r.stderr).toBe(0);
    expect(run(`echo x > ${pi}/settings.json`).status).not.toBe(0);
    expect(existsSync(`${pi}/trust.json.lock`)).toBe(false);
    expect(readFileSync(`${pi}/settings.json`, "utf8")).toBe("mine");
    expect(readFileSync(`${pi}/sessions/one`, "utf8")).toBe("s\n");
    expect(readFileSync(`${pi}/auth.json`, "utf8")).toBe("new\n");
  });

  test("OpenCode's first run finds the files it would stop without; an owner's own are left alone", () => {
    const fresh = boxed("opencode");
    expect(fresh.run(`test -s ${fresh.home}/.config/opencode/.gitignore && test -d ${fresh.home}/.cache/opencode/bin`).status).toBe(0);
    const own = boxed("opencode", { ".config/opencode/.gitignore": "mine" });
    expect(own.run("true").status).toBe(0);
    expect(readFileSync(`${own.home}/.config/opencode/.gitignore`, "utf8")).toBe("mine");
    expect(own.run(`echo x > ${own.home}/.config/opencode/opencode.json`).status).not.toBe(0);
  });
});
