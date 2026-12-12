import { describe, expect, it } from "vite-plus/test";
import { projectMonogram, railProjectOf, visibleProjects } from "./rail-store";

const p = (id: string) => ({ project: { id } });

describe("rail pick", () => {
  it("All shows every project", () => {
    const all = [p("a"), p("b")];
    expect(visibleProjects(all, null)).toEqual(all);
  });

  it("a picked project narrows the panel to it", () => {
    expect(visibleProjects([p("a"), p("b")], "b")).toEqual([p("b")]);
  });

  it("a picked project that is gone reads as All", () => {
    expect(railProjectOf("gone", ["a", "b"])).toBeNull();
    expect(visibleProjects([p("a"), p("b")], "gone")).toHaveLength(2);
  });
});

describe("projectMonogram", () => {
  it("takes the first letters of two words, or two letters of one", () => {
    expect(projectMonogram("aftermath-web")).toBe("AW");
    expect(projectMonogram("posely backend")).toBe("PB");
    expect(projectMonogram("posely")).toBe("PO");
    expect(projectMonogram("x")).toBe("X");
    expect(projectMonogram("--")).toBe("?");
  });
});
