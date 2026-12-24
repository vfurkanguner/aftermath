import { expect, test } from "vite-plus/test";
import { machineText } from "./agent-view";

test("the Machine row follows the card's thread: this Mac, moving to or moved to another machine", () => {
  const peer = { name: "Studio", hostId: "h1" };
  expect(machineText(undefined)).toBe("This Mac");
  expect(machineText({ state: "arriving", peer })).toBe("This Mac");
  expect(machineText({ state: "moving", peer })).toBe("Moving to Studio…");
  expect(machineText({ state: "moved", peer })).toBe("Studio");
  expect(machineText({ state: "moved", peer: null })).toBe("Another machine");
});
