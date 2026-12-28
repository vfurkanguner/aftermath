import type { HostAgentSignIn, Machine } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { agentsBox, needsAgents } from "./onboarding-machines-projects";

const agents = (claude: boolean | null, codex: boolean | null): HostAgentSignIn[] => [
  { agent: "claude", signedIn: claude },
  { agent: "codex", signedIn: codex },
];

it("the cloud host needs an agent when none is connected, or the default one is not", () => {
  expect(needsAgents(agents(false, false), "claude")).toBe(true);
  expect(needsAgents(agents(false, null), null)).toBe(true);
  expect(needsAgents(agents(false, true), "claude")).toBe(true);
  expect(needsAgents(agents(true, false), "claude")).toBe(false);
  expect(needsAgents(agents(null, true), "claude")).toBe(false);
});

it("its box is there with any host, and works once the host said who is signed in", () => {
  const host = (state: "running" | "asleep" | "waking", connected = true) => ({ connected, cloud: { state, detail: null, limitsReached: [] } }) as unknown as Machine;
  expect(agentsBox(host("waking"), null)).toBe("away");
  expect(agentsBox(host("asleep"), true)).toBe("away");
  expect(agentsBox(host("running", false), null)).toBe("off");
  expect(agentsBox(host("running"), null)).toBe("checking");
  expect(agentsBox(host("running"), true)).toBe("connect");
  expect(agentsBox(host("running"), false)).toBe("manage");
});
