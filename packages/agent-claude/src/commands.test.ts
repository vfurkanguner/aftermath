import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { commandsFromInit, commandsFromSdk, followLoopTools, keepsSessionOpen, LOOP_KEEP_OPEN_MS, LOOP_KEPT_OPEN_NOTICE, makeLoopTracker, projectCommandIn, syncLoopTracker } from "./commands.js";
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

describe("Claude Code's own /loop keeps its session open", () => {
  it("a created schedule holds the session (told once), a deleted one lets it go; a failed call changes nothing", () => {
    const t = makeLoopTracker();
    const now = 1_000;
    expect(followLoopTools(t, [{ type: "tool-call", name: "CronCreate", toolCallId: "c1" }], now)).toBeNull();
    expect(keepsSessionOpen(t, now)).toBe(false);
    expect(followLoopTools(t, [{ type: "tool-result", toolCallId: "c1", isError: false }], now)).toBe(LOOP_KEPT_OPEN_NOTICE);
    expect(keepsSessionOpen(t, now)).toBe(true);
    expect(keepsSessionOpen(t, now + LOOP_KEEP_OPEN_MS)).toBe(false);
    // A second loop: no second notice.
    expect(followLoopTools(t, [{ type: "tool-call", name: "CronCreate", toolCallId: "c2" }, { type: "tool-result", toolCallId: "c2" }], now)).toBeNull();
    expect(t.live).toBe(2);
    followLoopTools(t, [{ type: "tool-call", name: "CronDelete", toolCallId: "d1" }, { type: "tool-result", toolCallId: "d1", isError: true }], now);
    expect(t.live).toBe(2);
    followLoopTools(t, [{ type: "tool-call", name: "CronDelete", toolCallId: "d2" }, { type: "tool-result", toolCallId: "d2" }], now);
    followLoopTools(t, [{ type: "tool-call", name: "CronDelete", toolCallId: "d3" }, { type: "tool-result", toolCallId: "d3" }], now);
    expect(keepsSessionOpen(t, now)).toBe(false);
  });

  it("other tools never hold it", () => {
    const t = makeLoopTracker();
    followLoopTools(t, [{ type: "tool-call", name: "Bash", toolCallId: "b" }, { type: "tool-result", toolCallId: "b" }]);
    expect(keepsSessionOpen(t)).toBe(false);
  });

  it("a self-paced /loop (ScheduleWakeup) holds the session and is told once", () => {
    const t = makeLoopTracker();
    const now = 5_000;
    const notice = followLoopTools(
      t,
      [{ type: "tool-call", name: "ScheduleWakeup", toolCallId: "w1" }, { type: "tool-result", toolCallId: "w1", isError: false }],
      now,
    );
    expect(notice).toBe(LOOP_KEPT_OPEN_NOTICE);
    expect(keepsSessionOpen(t, now)).toBe(true);
  });

  it("the Stop hook's session_crons replace what the tool calls suggested", () => {
    const t = makeLoopTracker();
    const now = 5_000;
    followLoopTools(t, [{ type: "tool-call", name: "ScheduleWakeup", toolCallId: "w1" }, { type: "tool-result", toolCallId: "w1" }], now);
    // The wake-up fired and the agent set no new one: nothing is scheduled any more.
    syncLoopTracker(t, [], now + 60_000);
    expect(keepsSessionOpen(t, now + 60_000)).toBe(false);
    // A schedule the CLI lists holds the session, whatever the tool calls said.
    syncLoopTracker(t, [{ id: "c1", schedule: "*/5 * * * *", recurring: true, prompt: "check" }], now);
    expect(keepsSessionOpen(t, now)).toBe(true);
  });
});
