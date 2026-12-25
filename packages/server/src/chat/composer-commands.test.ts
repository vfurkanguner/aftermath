import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_BUILTINS, buildCatalog, type ComposerCommand } from "@aftermath/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vite-plus/test";
import { diskCommands, type FillInRequest, makeCommandsRegistry, makeFillIns } from "./composer-commands.js";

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
  it("Claude: project and personal commands and skills; its own /loop is a built-in, never the fill-in", async () => {
    const { project, home } = tree();
    const commands = await diskCommands({ agent: "claude", cwd: project, claudeDir: join(home, ".claude"), codexHome: null, home });
    expect(buildCatalog([...AGENT_BUILTINS["claude"]!, ...commands], [], ["loop"]).filter((c) => c.source !== "builtin")).toEqual([
      { name: "deploy", description: "Deploy the app", argumentHint: "<env>", source: "project" },
      { name: "ops:restart", description: "Restart a service", argumentHint: "", source: "project" },
      { name: "standup", description: "Write my standup", argumentHint: "", source: "personal" },
      { name: "pdf", description: "Read PDFs", argumentHint: "", source: "skill" },
    ]);
  });

  it("reads the given account folder and workdir, not the owner's home", async () => {
    const { project, home } = tree();
    const account = join(home, "account");
    mkdirSync(join(account, "commands"), { recursive: true });
    mkdirSync(join(account, "prompts"), { recursive: true });
    writeFileSync(join(account, "commands", "acct.md"), "The account's own\n");
    writeFileSync(join(account, "prompts", "acct.md"), "The account's prompt\n");
    const claude = await diskCommands({ agent: "claude", cwd: project, claudeDir: account, codexHome: account, home });
    expect(claude.filter((c) => c.source === "personal").map((c) => c.name)).toEqual(["acct"]);
    const codex = await diskCommands({ agent: "codex", cwd: project, claudeDir: account, codexHome: account, home });
    expect(codex.map((c) => c.name)).toEqual(["prompts:acct"]);
  });

  it("Claude: the commands and skills of its enabled plugins, their own folders too", async () => {
    const { project, home } = tree();
    const claudeDir = join(home, ".claude");
    const records: Record<string, unknown> = {};
    for (const name of ["on", "off"]) {
      const installPath = join(home, name);
      mkdirSync(join(installPath, "commands"), { recursive: true });
      mkdirSync(join(installPath, "skills", "plan"), { recursive: true });
      writeFileSync(join(installPath, "commands", "go.md"), "Go\n");
      writeFileSync(join(installPath, "skills", "plan", "SKILL.md"), "---\nname: plan\ndescription: Plan it\n---\n");
      mkdirSync(join(installPath, "commands", "db"), { recursive: true });
      writeFileSync(join(installPath, "commands", "db", "seed.md"), "Seed\n");
      mkdirSync(join(installPath, "extra", "ship"), { recursive: true });
      writeFileSync(join(installPath, "extra", "ship", "SKILL.md"), "---\nname: ship\ndescription: Ship it\n---\n");
      mkdirSync(join(installPath, ".claude-plugin"), { recursive: true });
      writeFileSync(join(installPath, ".claude-plugin", "plugin.json"), JSON.stringify({ name, skills: ["./extra", "../../project/.claude/skills"] }));
      records[`${name}@market`] = [{ scope: "user", installPath }];
    }
    mkdirSync(join(claudeDir, "plugins"), { recursive: true });
    writeFileSync(join(claudeDir, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: records }));
    writeFileSync(join(claudeDir, "settings.json"), JSON.stringify({ enabledPlugins: { "on@market": true, "off@market": false } }));
    const commands = await diskCommands({ agent: "claude", cwd: project, claudeDir, codexHome: null, home });
    expect(commands.filter((c) => /^(on|off):/.test(c.name)).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "on:db:seed", description: "Seed", argumentHint: "", source: "plugin" },
      { name: "on:go", description: "Go", argumentHint: "", source: "plugin" },
      { name: "on:plan", description: "Plan it", argumentHint: "", source: "skill" },
      { name: "on:ship", description: "Ship it", argumentHint: "", source: "skill" },
    ]);
    // The project's own settings win over the owner's.
    writeFileSync(join(project, ".claude", "settings.local.json"), JSON.stringify({ enabledPlugins: { "on@market": false, "off@market": true } }));
    const local = await diskCommands({ agent: "claude", cwd: project, claudeDir, codexHome: null, home });
    expect(local.some((c) => c.name.startsWith("on:"))).toBe(false);
    expect(local.some((c) => c.name === "off:plan")).toBe(true);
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
    expect(buildCatalog(registry.get("t1")!, [], ["loop"]).filter((c) => c.source === "fill-in")).toEqual([]);
    registry.forget("t1");
    expect(registry.get("t1")).toBeNull();
  });

  it("the agent's terminal list from its init frame still hides those commands once the full list replaces it", () => {
    const registry = makeCommandsRegistry();
    const statusline: ComposerCommand = { name: "statusline-x", description: "", argumentHint: "", source: "builtin" };
    const review: ComposerCommand = { name: "review", description: "Review", argumentHint: "", source: "builtin" };
    registry.note("t1", { type: "commands", partial: true, commands: [review], terminalOnly: ["statusline-x"] });
    registry.note("t1", { type: "commands", commands: [review, statusline] });
    expect(buildCatalog(registry.get("t1")!, registry.terminalOnly("t1")).map((c) => c.name)).toEqual(["review"]);
    registry.forget("t1");
    expect(registry.terminalOnly("t1")).toEqual([]);
  });
});

describe("a fill-in sent in a chat", () => {
  const web: ComposerCommand = { name: "web", description: "", argumentHint: "", source: "builtin" };
  const setup = () => {
    const fillIns = makeFillIns();
    const ran: FillInRequest[] = [];
    const agent: string[] = [];
    const send = (text: string) => Effect.sync(() => (agent.push(text), { turnId: "turn-1" }));
    const route = (text: string, own: ReadonlyArray<ComposerCommand>, attachmentIds: string[] = []) =>
      Effect.runPromise(fillIns.route({ threadId: "t1", text, attachmentIds }, Effect.succeed(own), send(text), { turnId: "" }));
    return { fillIns, ran, agent, route };
  };

  it("runs in Aftermath for an agent without the command: it never reaches the agent, no turn starts", async () => {
    const { fillIns, ran, agent, route } = setup();
    fillIns.register("loop", (req) => Effect.sync(() => void ran.push(req)));
    expect(await route("/loop 5m check the build", [web])).toEqual({ turnId: "" });
    expect(ran).toEqual([{ threadId: "t1", args: "5m check the build", text: "/loop 5m check the build" }]);
    expect(agent).toEqual([]);
  });

  it("goes to the agent when it has its own (Claude's /loop), when nothing runs it, or with attachments", async () => {
    const withRunner = setup();
    withRunner.fillIns.register("loop", (req) => Effect.sync(() => void withRunner.ran.push(req)));
    expect(await withRunner.route("/loop 5m check", AGENT_BUILTINS["claude"]!)).toEqual({ turnId: "turn-1" });
    expect(await withRunner.route("/loop 5m check", [web], ["att-1"])).toEqual({ turnId: "turn-1" });
    expect(await withRunner.route("/web aftermath", [web])).toEqual({ turnId: "turn-1" });
    expect(withRunner.ran).toEqual([]);
    expect(withRunner.agent).toEqual(["/loop 5m check", "/loop 5m check", "/web aftermath"]);

    const none = setup();
    expect(await none.route("/loop 5m check", [web])).toEqual({ turnId: "turn-1" });
    expect(none.fillIns.runnable()).toEqual([]);
  });
});
