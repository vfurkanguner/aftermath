import { describe, expect, test } from "vite-plus/test";
import { cardKeyTarget, isKeyHit } from "./card-key-target";

/* Card keys: ⌘K finds a card by its key, in any case, in the project that owns the key. */

const PROJECTS = [
  { id: "p1", name: "aftermath", cardKey: "AFT" },
  { id: "p2", name: "posely-backend", cardKey: "PB" },
  { id: "p3", name: "older" },
];

describe("cardKeyTarget", () => {
  test("a key in any case names its project's card, in canonical form", () => {
    expect(cardKeyTarget("AFT-123", PROJECTS)).toEqual({ projectId: "p1", projectName: "aftermath", key: "AFT-123" });
    expect(cardKeyTarget("aft-123", PROJECTS)).toEqual({ projectId: "p1", projectName: "aftermath", key: "AFT-123" });
    expect(cardKeyTarget("  pb-7 ", PROJECTS)?.projectId).toBe("p2");
  });

  test("a key no project owns, or text that is no key, names nothing", () => {
    expect(cardKeyTarget("XYZ-1", PROJECTS)).toBeNull();
    expect(cardKeyTarget("AFT", PROJECTS)).toBeNull();
    expect(cardKeyTarget("AFT-0", PROJECTS)).toBeNull();
    expect(cardKeyTarget("fix AFT-12", PROJECTS)).toBeNull();
    expect(cardKeyTarget("", PROJECTS)).toBeNull();
  });
});

test("the server's exact key hit: a card hit whose snippet starts with the key, marked", () => {
  const hit = (snippet: { text: string; hit: boolean }[], kind: "card" | "thread" = "card") =>
    ({ kind, id: "c1", projectId: "p", threadId: null, turnId: null, cardId: "c1", path: null, atMs: null, title: "t", snippet }) as const;
  expect(isKeyHit(hit([{ text: "AFT-12", hit: true }, { text: " Fix", hit: false }]), "aft-12")).toBe(true);
  expect(isKeyHit(hit([{ text: "AFT-12", hit: false }]), "AFT-12")).toBe(false);
  expect(isKeyHit(hit([{ text: "AFT-13", hit: true }]), "AFT-12")).toBe(false);
  expect(isKeyHit(hit([{ text: "AFT-12", hit: true }], "thread"), "AFT-12")).toBe(false);
});
