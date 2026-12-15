import { describe, expect, test } from "vite-plus/test";
import { cardKeyTarget } from "./card-key-target";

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
