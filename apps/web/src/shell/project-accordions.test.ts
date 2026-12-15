import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";

/*
 * The panel's Projects accordions (owner 2026-12-15): the rail picks no project, so the panel lists
 * every project of the workspace; which accordions are open is the only per-project state left.
 */

const stored = new Map<string, string>();
let acc: typeof import("./project-accordions");

beforeAll(() => {
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
    },
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(async () => {
  stored.clear();
  vi.resetModules();
  acc = await import("./project-accordions");
});

describe("accordionOpen", () => {
  test("with no choice, only the panel's current project is open", () => {
    const choices = acc.getProjectAccordions();
    expect(acc.accordionOpen(choices, "a", "a")).toBe(true);
    expect(acc.accordionOpen(choices, "b", "a")).toBe(false);
    expect(acc.accordionOpen(choices, "b", undefined)).toBe(false);
  });

  test("the owner's choice wins over the default, both ways", () => {
    acc.setProjectAccordion("a", false);
    acc.setProjectAccordion("b", true);
    const choices = acc.getProjectAccordions();
    expect(acc.accordionOpen(choices, "a", "a")).toBe(false);
    expect(acc.accordionOpen(choices, "b", "a")).toBe(true);
  });

  test("Reveal in sidebar opens a closed project's accordion", () => {
    acc.setProjectAccordion("b", false);
    acc.openProjectAccordion("b");
    expect(acc.accordionOpen(acc.getProjectAccordions(), "b", "a")).toBe(true);
  });
});

test("choices are kept across a restart; a broken store reads as none", async () => {
  acc.setProjectAccordion("b", true);
  expect(JSON.parse(stored.get(acc.KEY_PROJECT_ACCORDIONS)!)).toEqual({ b: true });
  vi.resetModules();
  const again = await import("./project-accordions");
  expect(again.getProjectAccordions()).toEqual({ b: true });

  stored.set(acc.KEY_PROJECT_ACCORDIONS, "[1,2]");
  vi.resetModules();
  expect((await import("./project-accordions")).getProjectAccordions()).toEqual({});
});
