import type { SHELL_TO_SERVER } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { installPowerEvents, type PowerMonitorLike } from "./power-events.js";

const fakeMonitor = () => {
  const listeners = new Map<string, Set<() => void>>();
  const monitor: PowerMonitorLike = {
    on: (event, listener) => {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    off: (event, listener) => {
      listeners.get(event)?.delete(listener);
    },
  };
  const emit = (event: string) => {
    for (const listener of listeners.get(event) ?? []) listener();
  };
  return { monitor, emit };
};

test("suspend and resume are posted to the server as power messages, until uninstalled", () => {
  const { monitor, emit } = fakeMonitor();
  const posted: SHELL_TO_SERVER[] = [];
  const uninstall = installPowerEvents(monitor, (m) => posted.push(m));
  emit("suspend");
  emit("resume");
  expect(posted).toEqual([
    { type: "power", event: "suspend" },
    { type: "power", event: "resume" },
  ]);
  uninstall();
  emit("suspend");
  expect(posted).toHaveLength(2);
});
