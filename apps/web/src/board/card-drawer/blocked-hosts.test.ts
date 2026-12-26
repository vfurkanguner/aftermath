import { blockedHostLine, type CardActivity } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { activityStep } from "./activity-kind";
import { stillBlocked } from "./blocked-hosts";

const lines = (...texts: string[]) => texts.map((text, i) => ({ at: `2026-01-01T00:00:0${i}Z`, text }) as CardActivity);
const activity = lines("Started", blockedHostLine("a.dev"), blockedHostLine("b.dev"), blockedHostLine("a.dev"));

test("lists each refused host once, newest first, until it is allowed", () => {
  expect(stillBlocked(activity, { on: true, hosts: [], builtIn: [] })).toEqual(["a.dev", "b.dev"]);
  expect(stillBlocked(activity, { on: true, hosts: ["a.dev"], builtIn: ["b.dev"] })).toEqual([]);
});

test("nothing while the list is off: the network is open", () => {
  expect(stillBlocked(activity, { on: false, hosts: [], builtIn: [] })).toEqual([]);
});

test("the activity line wants a look", () => {
  expect(activityStep(blockedHostLine("failed.dev"))).toMatchObject({ kind: "attention", tone: "warning" });
});
