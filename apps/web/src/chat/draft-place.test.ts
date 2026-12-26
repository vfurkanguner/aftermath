import type { AgentId, HostAgentSignIn, Machine } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { draftPlace } from "./draft-place";

const machine = (m: Omit<Partial<Machine>, "cloud"> & { readonly cloud?: object }): Machine =>
  ({ id: "c1", name: "My cloud host", kind: "cloud", state: "waiting", connected: true, problem: null, ...m }) as Machine;
const at = (of: { place?: string | null; made?: string | null; stage?: "pick" | "pay" | "start"; machines?: Machine[] | null; agents?: HostAgentSignIn[] | null; agent?: AgentId }) =>
  draftPlace({ place: "c1", stage: "pick", made: null, machines: [machine({})], agents: null, agent: "claude", ...of });

test("this Mac, and a cloud host that is up", () => {
  expect(at({ place: null })).toEqual({ hostId: null, machine: null, send: "here" });
  expect(at({}).send).toBe("there");
  // An own server too; its agent's sign-in counts there as well.
  expect(at({ machines: [machine({ kind: "server" })], agents: [{ agent: "claude", signedIn: true }] }).send).toBe("there");
});

test("Aftermath Cloud picked before there is a host: to buy, then on its way", () => {
  expect(at({ place: "cloud" }).send).toBe("buy");
  expect(at({ place: "cloud", stage: "pay" }).send).toBe("buy");
  expect(at({ place: "cloud", stage: "start" })).toMatchObject({ hostId: null, send: "starting" });
  expect(at({ place: "cloud", stage: "start", made: "c1", machines: [] })).toMatchObject({ hostId: "c1", send: "starting" });
  expect(at({ machines: [machine({ connected: false, cloud: { state: "waking" } })] }).send).toBe("starting");
});

test("a sleeping host takes it, it is woken; one that cannot does not", () => {
  expect(at({ machines: [machine({ state: "asleep", cloud: { state: "asleep" } })] }).send).toBe("there");
  expect(at({ machines: [machine({ connected: false, cloud: { state: "failed" } })] }).send).toBe("away");
  expect(at({ machines: [machine({ kind: "server", state: "offline" })] }).send).toBe("away");
  expect(at({ machines: [] }).send).toBe("away");
});

test("the picked agent signed out there: it is connected first; unknown or another one is not", () => {
  expect(at({ agents: [{ agent: "claude", signedIn: false }] }).send).toBe("connect");
  expect(at({ agents: [{ agent: "claude", signedIn: null }] }).send).toBe("there");
  expect(at({ agent: "codex", agents: [{ agent: "claude", signedIn: false }, { agent: "codex", signedIn: true }] }).send).toBe("there");
});
