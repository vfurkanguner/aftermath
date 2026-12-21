import { CARD_PRIORITIES, CARD_TYPES } from "@aftermath/contracts";
import { describe, expect, test } from "vite-plus/test";
import { isIconName } from "@/components/ui/icon";
import { acceptanceState, FIELDS_COPY, PRIORITY_ICON, priorityTitle, TYPE_ICON, typeTitle } from "./fields-view";

describe("card fields view", () => {
  test("AFT-609: the acceptance tests' state: none, recorded, waiting for the owner's OK, approved", () => {
    const tests = [{ file: "e2e/a.spec.ts", name: "a", kind: "e2e" as const, checks: "b" }];
    expect(acceptanceState({})).toBeNull();
    expect(acceptanceState({ acceptance: { tests, recordedAt: "t", approvedAt: null } })).toBe(FIELDS_COPY.acceptanceRecorded);
    expect(acceptanceState({ acceptance: { tests, recordedAt: "t", approvedAt: null }, acceptanceGate: true })).toBe(
      FIELDS_COPY.acceptanceWaiting,
    );
    expect(acceptanceState({ acceptance: { tests, recordedAt: "t", approvedAt: "u" }, acceptanceGate: true })).toBe(
      FIELDS_COPY.acceptanceApproved,
    );
  });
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
