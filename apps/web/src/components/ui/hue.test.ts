import { describe, expect, test } from "vite-plus/test";
import { HUE_SOLID, HUE_TEXT, HUE_TINT, HUES, hueOf, isHue } from "./hue";

/* UI 8: a colour derived from an id stays the same for that id, everywhere, forever. */

describe("hueOf", () => {
  test("the same seed always gets the same hue", () => {
    for (const seed of ["", "a", "card-1", "acc-7335863e-5634", "Veyis Furkan Güner", "🚀 launch"]) {
      const first = hueOf(seed);
      for (let n = 0; n < 5; n++) expect(hueOf(seed), seed).toBe(first);
      expect(isHue(first)).toBe(true);
    }
  });

  test("pinned values: changing the function would recolour every avatar and project", () => {
    // FNV-1a (32 bit) of the UTF-16 code units, modulo the eight hues in their declared order.
    expect(HUES).toEqual(["blue", "teal", "green", "amber", "orange", "red", "pink", "violet"]);
    expect(hueOf("")).toBe("red"); // the offset basis, 2166136261 % 8 = 5
    expect(hueOf("a")).toBe("orange");
    expect(hueOf("card-1")).toBe("red");
    expect(hueOf("card-2")).toBe("orange");
    expect(hueOf("card-3")).toBe("violet");
    expect(hueOf("Alan Turing")).toBe("blue");
    expect(hueOf("Barbara Liskov")).toBe("green");
  });

  test("similar ids spread over the whole palette", () => {
    const counts = new Map<string, number>();
    for (let n = 0; n < 800; n++) {
      const hue = hueOf(`card-${n}`);
      counts.set(hue, (counts.get(hue) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual([...HUES].sort());
    // Roughly even: no hue gets fewer than half or more than double its share (100 each).
    for (const [hue, n] of counts) {
      expect(n, hue).toBeGreaterThan(50);
      expect(n, hue).toBeLessThan(200);
    }
  });

  test("neighbouring ids do not all share a colour", () => {
    const hues = new Set(["card-1", "card-2", "card-3", "card-4", "card-5"].map(hueOf));
    expect(hues.size).toBeGreaterThan(2);
  });

  test("every hue has its text, tint and solid utility", () => {
    for (const hue of HUES) {
      expect(HUE_TEXT[hue]).toBe(`text-hue-${hue}`);
      expect(HUE_TINT[hue]).toBe(`bg-hue-${hue}-bg`);
      expect(HUE_SOLID[hue]).toBe(`bg-hue-${hue}`);
    }
    expect(isHue("purple")).toBe(false);
  });
});
