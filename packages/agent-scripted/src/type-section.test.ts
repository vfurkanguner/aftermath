import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARD_TYPE_HEADING } from "@aftermath/contracts";
import { expect, test } from "vite-plus/test";
import { pickFixturePath, withoutTypeSection } from "./index.js";

// Card fields: the type section the engine appends to a card run's prompt is not the card's text,
// so `{{promptLast}}` still reads the task's last word (phase-6 `write-main a` → `main-a.txt`).
test("a trailing type section is dropped; a prompt without one is unchanged", () => {
  const task = "write-main a";
  expect(withoutTypeSection(`${task}\n\n${CARD_TYPE_HEADING} this card has none yet. From what it asks, set one.`)).toBe(task);
  expect(withoutTypeSection(task)).toBe(task);
  expect(withoutTypeSection(`${task}\n\nCard notes: kept`)).toBe(`${task}\n\nCard notes: kept`);
});

test("pickFixturePath recognizes Bounded In-Place Steward Mode ahead of a Review fix prompt", () => {
  const dir = mkdtempSync(join(tmpdir(), "scripted-steward-"));
  try {
    writeFileSync(join(dir, "Review.json"), '{"steps":[]}');
    const prompt = [
      "## Bounded In-Place Steward Mode (Workflow v2.1)",
      "This fix is eligible for a fast bounded repair (<= 30 changed lines across: src/app.ts).",
      "- Edit ONLY the anchored files above to fix the blocking review findings.",
      "",
      "Review requested changes: fix FINDING-ALPHA in src/app.ts.",
    ].join("\n");
    expect(pickFixturePath(dir, prompt)).toBe(join(dir, "Review.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
