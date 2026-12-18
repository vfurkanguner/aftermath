import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildCatalog } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { diskCommands, makeCommandsRegistry } from "./composer-commands.js";

const tree = () => {
  const root = mkdtempSync(join(tmpdir(), "aft-composer-"));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(join(project, ".claude", "commands", "ops"), { recursive: true });
  mkdirSync(join(project, ".claude", "skills", "pdf"), { recursive: true });
  mkdirSync(join(home, ".claude", "commands"), { recursive: true });
  mkdirSync(join(home, ".codex", "prompts"), { recursive: true });
  writeFileSync(join(project, ".claude", "commands", "deploy.md"), "---\ndescription: Deploy the app\nargument-hint: <env>\n---\nDeploy to $ARGUMENTS\n");
  writeFileSync(join(project, ".claude", "commands", "ops", "restart.md"), "# Restart a service\n");
  writeFileSync(join(project, ".claude", "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: Read PDFs\n---\n");
  writeFileSync(join(home, ".claude", "commands", "standup.md"), "Write my standup\n");
  writeFileSync(join(home, ".codex", "prompts", "fix.md"), "---\ndescription: Fix it\n---\nFix $1\n");
  return { project, home };
};

describe("a chat's commands before its agent announced any", () => {
  it("Claude: project and personal commands and skills, then the /loop fill-in", async () => {
    const { project, home } = tree();
    const commands = await diskCommands({ agent: "claude", cwd: project, claudeDir: join(home, ".claude"), codexHome: null, home });
    expect(buildCatalog(commands)).toEqual([
      { name: "deploy", description: "Deploy the app", argumentHint: "<env>", source: "project" },
      { name: "ops:restart", description: "Restart a service", argumentHint: "", source: "project" },
      { name: "standup", description: "Write my standup", argumentHint: "", source: "personal" },
      { name: "pdf", description: "Read PDFs", argumentHint: "", source: "skill" },
      { name: "loop", description: expect.any(String), argumentHint: "[interval] <prompt>", source: "fill-in" },
    ]);
  });

  it("Codex: its prompts; an ACP agent: none until its session announces them", async () => {
    const { project, home } = tree();
    expect(await diskCommands({ agent: "codex", cwd: project, claudeDir: join(home, ".claude"), codexHome: null, home })).toEqual([
      { name: "prompts:fix", description: "Fix it", argumentHint: "", source: "personal" },
    ]);
    expect(await diskCommands({ agent: "antigravity", cwd: project, claudeDir: join(home, ".claude"), codexHome: null, home })).toEqual([]);
  });
});

describe("the registry", () => {
  it("keeps each thread's latest announced list; names-only keeps descriptions", () => {
    const registry = makeCommandsRegistry();
    expect(registry.get("t1")).toBeNull();
    registry.note("t1", { type: "commands", commands: [{ name: "loop", description: "Claude's loop", argumentHint: "<x>", source: "builtin" }] });
    registry.note("t1", { type: "commands", partial: true, commands: [{ name: "loop", description: "", argumentHint: "", source: "builtin" }] });
    expect(registry.get("t1")).toEqual([{ name: "loop", description: "Claude's loop", argumentHint: "<x>", source: "builtin" }]);
    // The agent's own /loop runs: no fill-in.
    expect(buildCatalog(registry.get("t1")!).filter((c) => c.source === "fill-in")).toEqual([]);
    registry.forget("t1");
    expect(registry.get("t1")).toBeNull();
  });
});
