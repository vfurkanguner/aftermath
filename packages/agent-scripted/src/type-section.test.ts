import { CARD_TYPE_HEADING } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { withoutTypeSection } from "./index.js";

// Card fields: the type section the engine appends to a card run's prompt is not the card's text,
// so `{{promptLast}}` still reads the task's last word (phase-6 `write-main a` → `main-a.txt`).
test("a trailing type section is dropped; a prompt without one is unchanged", () => {
  const task = "write-main a";
  expect(withoutTypeSection(`${task}\n\n${CARD_TYPE_HEADING} this card has none yet. From what it asks, set one.`)).toBe(task);
  expect(withoutTypeSection(task)).toBe(task);
  expect(withoutTypeSection(`${task}\n\nCard notes: kept`)).toBe(`${task}\n\nCard notes: kept`);
});
