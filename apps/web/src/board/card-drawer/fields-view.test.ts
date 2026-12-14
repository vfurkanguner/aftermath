import { CARD_PRIORITIES, CARD_TYPES } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { isIconName } from "@/components/ui/icon";
import { PRIORITY_ICON, priorityTitle, TYPE_ICON, typeTitle } from "./fields-view";

describe("card fields view", () => {
  test("every priority and type has an icon of the vocabulary", () => {
    for (const p of CARD_PRIORITIES) expect(isIconName(PRIORITY_ICON[p]), p).toBe(true);
    for (const t of CARD_TYPES) expect(isIconName(TYPE_ICON[t]), t).toBe(true);
  });
  test("tooltips", () => {
    expect(priorityTitle("high", undefined)).toBe("Priority: High");
    expect(priorityTitle("low", "medium")).toBe("Priority: Low (raised to Medium: waiting long in To do)");
    expect(typeTitle("chore")).toBe("Type: Chore");
  });
});
