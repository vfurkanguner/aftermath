import { AFTERMATH_RUN_ID_ENV, SET_UP_E2E_CARD_TITLE } from "@aftermath/contracts";
import { beforeEach, expect, test, vi } from "vite-plus/test";

/*
 * AFT-599: a strict card stopped in Test with "Set up e2e for this project" gets a way forward
 * from its drawer: "Create a Set up e2e card" (a To do card whose brief names it) or "Let unit
 * tests stand in" (the project's setting on, then this card on to Merge).
 */

const calls: { readonly kind: string; readonly args: unknown }[] = [];
let openSetUp: { key: string; title: string } | undefined;
let settingsReply: { ok: true; value: unknown } | { ok: false; error: unknown } = { ok: true, value: {} };

vi.mock("@/data/connection", () => ({
  call: async (fn: (c: Record<string, (p: unknown) => unknown>) => unknown) =>
    fn({
      SetTestSettings: (p: unknown) => {
        calls.push({ kind: "SetTestSettings", args: p });
        return settingsReply;
      },
    }),
  onConnected: () => () => undefined,
}));
vi.mock("@/data/board", () => ({
  createCard: async (...args: unknown[]) => {
    calls.push({ kind: "createCard", args });
    return { ok: true, card: { key: "BRO-30", title: SET_UP_E2E_CARD_TITLE } };
  },
  moveCard: async (...args: unknown[]) => {
    calls.push({ kind: "moveCard", args });
    return { ok: true };
  },
  findBoardCardByTitle: (_projectId: string, title: string) => (title === SET_UP_E2E_CARD_TITLE ? openSetUp : undefined),
  openCardThread: () => undefined,
  openTestReport: async () => null,
  setUpE2e: async () => null,
}));

const { createSetUpE2eCard, letUnitTestsStandIn, setUpCardCreatedCopy, setUpCardExistsCopy } = await import("./card-tests");

beforeEach(() => {
  calls.splice(0);
  openSetUp = undefined;
  settingsReply = { ok: true, value: {} };
});

test("Create a Set up e2e card: a To do card whose brief names the stopped card and per-run test state", async () => {
  expect(await createSetUpE2eCard({ projectId: "p1", key: "BRO-3", title: "Auth" })).toEqual({ ok: true, key: "BRO-30" });
  expect(calls).toHaveLength(1);
  const [projectId, column, title, accountId, opts] = calls[0]?.args as [string, string, string, undefined, { description: string }];
  expect([projectId, column, title, accountId]).toEqual(["p1", "todo", SET_UP_E2E_CARD_TITLE, undefined]);
  expect(opts.description).toContain("BRO-3");
  expect(opts.description).toContain(AFTERMATH_RUN_ID_ENV);
  expect(setUpCardCreatedCopy("BRO-30")).toBe("Created BRO-30 in To do. Run this card's tests again once it is merged.");
});

test("AFT-615: an open Set up e2e card in the project is named, not made again", async () => {
  openSetUp = { key: "BRO-30", title: SET_UP_E2E_CARD_TITLE };
  expect(await createSetUpE2eCard({ projectId: "p1", key: "BRO-4", title: "Billing" })).toEqual({ ok: true, key: "BRO-30", existed: true });
  expect(calls).toHaveLength(0);
  expect(setUpCardExistsCopy("BRO-30")).toBe("BRO-30 already sets up e2e for this project. Run this card's tests again once it is merged.");
});

test("Let unit tests stand in: the project's setting on, then the card on to Merge", async () => {
  expect(await letUnitTestsStandIn({ id: "c1", projectId: "p1" })).toBeNull();
  expect(calls).toEqual([
    { kind: "SetTestSettings", args: { projectId: "p1", unitTestsStandIn: true } },
    { kind: "moveCard", args: ["c1", "merge", 0] },
  ]);
});

test("a paired non-owner's stand-in is refused: the card stays, the drawer says why", async () => {
  settingsReply = { ok: false, error: { _tag: "OwnerOnlySetting" } };
  expect(await letUnitTestsStandIn({ id: "c1", projectId: "p1" })).toBe("Only the owner can do that.");
  expect(calls.map((c) => c.kind)).toEqual(["SetTestSettings"]);
});
