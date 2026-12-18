import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { commandsFromInit, commandsFromSdk, projectCommandIn } from "./commands.js";
import { makeMapState, mapSdkMessage } from "./map-messages.js";

const init = {
  type: "system",
  subtype: "init",
  session_id: "s1",
  slash_commands: ["compact", "review", "deploy", "statusline", "gh:pr", "pdf"],
  skills: ["pdf"],
  terminal_slash_commands: ["statusline"],
};

describe("Claude's session commands", () => {
  it("the init frame names the commands and skills (partial), without the terminal ones", () => {
    const signal = commandsFromInit(init);
    expect(signal?.partial).toBe(true);
    expect(signal?.commands.map((c) => `${c.source}:${c.name}`)).toEqual([
      "builtin:compact",
      "builtin:review",
      "builtin:deploy",
      "plugin:gh:pr",
      "skill:pdf",
    ]);
  });

  it("an init frame without slash_commands gives none", () => {
    expect(commandsFromInit({ type: "system", subtype: "init" })).toBeNull();
  });

  it("supportedCommands gives descriptions, hints and where each came from", () => {
    const dir = mkdtempSync(join(tmpdir(), "aft-cmds-"));
    mkdirSync(join(dir, ".claude", "commands", "ops"), { recursive: true });
    writeFileSync(join(dir, ".claude", "commands", "deploy.md"), "Deploy it");
    writeFileSync(join(dir, ".claude", "commands", "ops", "restart.md"), "Restart");
    const signal = commandsFromSdk(
      [
        { name: "compact", description: "Compact the conversation", argumentHint: "[instructions]", builtin: true },
        { name: "deploy", description: "Deploy", argumentHint: "<env>" },
        { name: "ops:restart", description: "Restart", argumentHint: "" },
        { name: "mine", description: "Personal one", argumentHint: "" },
        { name: "gh:pr", description: "Open a PR", argumentHint: "" },
        { name: "pdf", description: "Read PDFs", argumentHint: "" },
      ],
      new Set(["pdf"]),
      projectCommandIn(dir),
    );
    expect(signal.partial).toBeUndefined();
    expect(signal.commands).toEqual([
      { name: "compact", description: "Compact the conversation", argumentHint: "[instructions]", source: "builtin" },
      { name: "deploy", description: "Deploy", argumentHint: "<env>", source: "project" },
      { name: "ops:restart", description: "Restart", argumentHint: "", source: "project" },
      { name: "mine", description: "Personal one", argumentHint: "", source: "personal" },
      { name: "gh:pr", description: "Open a PR", argumentHint: "", source: "plugin" },
      { name: "pdf", description: "Read PDFs", argumentHint: "", source: "skill" },
    ]);
  });

  it("projectCommandIn never leaves the folder", () => {
    expect(projectCommandIn("/nowhere")("../etc:passwd")).toBe(false);
    expect(projectCommandIn("/nowhere")("a:")).toBe(false);
  });

  it("the mapper emits the init frame's commands and a commands_changed frame's full list", () => {
    const state = makeMapState({ usageBaseline: null, resumed: false });
    const first = mapSdkMessage(init as never, state);
    expect(first.filter((e) => e.type === "commands")).toHaveLength(1);
    expect(state.skills.has("pdf")).toBe(true);
    const changed = mapSdkMessage(
      { type: "system", subtype: "commands_changed", session_id: "s1", uuid: "u", commands: [{ name: "pdf", description: "PDFs", argumentHint: "" }] } as never,
      state,
    );
    expect(changed).toEqual([{ type: "commands", commands: [{ name: "pdf", description: "PDFs", argumentHint: "", source: "skill" }] }]);
  });
});
