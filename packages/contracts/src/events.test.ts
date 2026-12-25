import { expect, test } from "vite-plus/test";
import { type EventBody, rewoundTurnIds } from "./events.js";

const at = (turnId: string, body: EventBody) => ({ turnId, body });
const message = (turnId: string) => at(turnId, { type: "user-message", text: turnId });

test("an edited message takes back its turn and every later one, never its own new turn", () => {
  const events = [message("a"), message("b"), message("c"), at("d", { type: "turns-rewound", fromTurnId: "b" }), message("d"), message("e")];
  expect([...rewoundTurnIds(events)]).toEqual(["b", "c"]);
  // A second edit, of the turn before the first one.
  expect([...rewoundTurnIds([...events, at("f", { type: "turns-rewound", fromTurnId: "a" }), message("f")])].sort()).toEqual(["a", "b", "c", "d", "e"]);
});

test("a turn nobody knows takes nothing back", () => {
  expect(rewoundTurnIds([message("a"), at("b", { type: "turns-rewound", fromTurnId: "gone" })]).size).toBe(0);
});
