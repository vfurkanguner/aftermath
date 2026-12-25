import { agentThreadSandbox } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { boardAgentSandbox } from "./board-agent-sandbox.js";

const base = { prefs: { extraWritePaths: [] }, newChatsLocked: false, needsSandbox: false, nonOwner: false, from: [] };

test("the owner's choice: off as shipped, else as new threads start, else its own setting", () => {
  expect(agentThreadSandbox({ extraWritePaths: [] }, false)).toBe("off");
  expect(agentThreadSandbox({ extraWritePaths: [], newChats: "on" }, false)).toBe("on");
  expect(agentThreadSandbox({ extraWritePaths: [], newChats: "on", agentThreads: "off" }, false)).toBe("off");
  expect(agentThreadSandbox({ extraWritePaths: [], newChats: "off", agentThreads: "on" }, false)).toBe("on");
  // A team that locks new threads sandboxed holds for the board's; one that locks them off does not force these off.
  expect(agentThreadSandbox({ extraWritePaths: [], newChats: "on", agentThreads: "off" }, true)).toBe("on");
  expect(agentThreadSandbox({ extraWritePaths: [], newChats: "off", agentThreads: "on" }, true)).toBe("on");
});

test("a board thread starts unsandboxed only when nothing calls for the sandbox", () => {
  expect(boardAgentSandbox(base)).toBe("off");
  expect(boardAgentSandbox({ ...base, from: ["off", "off"] })).toBe("off");
  expect(boardAgentSandbox({ ...base, prefs: { extraWritePaths: [], agentThreads: "on" } })).toBe("on");
  expect(boardAgentSandbox({ ...base, needsSandbox: true })).toBe("on");
  expect(boardAgentSandbox({ ...base, nonOwner: true })).toBe("on");
  // A sandboxed maker, or one that is gone: never less confined than it.
  expect(boardAgentSandbox({ ...base, from: ["off", "on"] })).toBe("on");
  expect(boardAgentSandbox({ ...base, from: [undefined] })).toBe("on");
});
