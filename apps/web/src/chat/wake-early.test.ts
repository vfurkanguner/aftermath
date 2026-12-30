import type { Machine } from "@aftermath/contracts";
import { beforeEach, expect, test, vi } from "vite-plus/test";

const calls = vi.hoisted(() => [] as string[]);
vi.mock("@/data/connection", () => ({
  call: (f: (c: { WakeMachine: (p: { machineId: string }) => void }) => void) => {
    f({ WakeMachine: ({ machineId }) => void calls.push(machineId) });
    return Promise.resolve({ ok: true });
  },
}));
const { earlyWaker, sleeperOf } = await import("./wake-early");

beforeEach(() => void calls.splice(0));
const machine = (m: object): Machine => ({ id: "c1", name: "My cloud host", kind: "cloud", state: "asleep", connected: true, problem: null, cloud: { state: "asleep" }, ...m }) as Machine;

test("only a paired cloud host asleep, with hours left", () => {
  expect(sleeperOf(machine({}))).toBe("c1");
  expect(sleeperOf(machine({ cloud: { state: "asleep", held: "hours" } }))).toBeNull();
  expect(sleeperOf(machine({ cloud: { state: "waking" } }))).toBeNull();
  expect(sleeperOf(machine({ connected: false }))).toBeNull();
  expect(sleeperOf(machine({ kind: "server" }))).toBeNull();
  expect(sleeperOf(null)).toBeNull();
});

test("woken once while a message is written, not for a few stray keys", () => {
  let now = 0;
  const type = earlyWaker(() => now);
  type("c1", "", "fix        ");
  type(null, "", "fix the checkout total");
  type("c1", "", "fix the");
  expect(calls).toEqual([]);
  type("c1", "fix the", "fix the che");
  type("c1", "fix the che", "fix the checkout total");
  expect(calls).toEqual(["c1"]);
  // Asleep again much later.
  now = 6 * 60_000;
  type("c1", "", "a");
  type("c1", "a", "");
  expect(calls).toEqual(["c1"]);
  type("c1", "", "now the tests");
  expect(calls).toEqual(["c1", "c1"]);
});

test("a message that was there already wakes nothing when a key or two change it, or it is deleted", () => {
  const type = earlyWaker(() => 0);
  const kept = "a long message kept from yesterday";
  type("c2", kept, `${kept}s`);
  for (let n = kept.length; n > 0; n--) type("c2", kept.slice(0, n), kept.slice(0, n - 1));
  expect(calls).toEqual([]);
});
