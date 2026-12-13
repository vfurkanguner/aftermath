import { describe, expect, it } from "vite-plus/test";
import { getRailProject, projectMonograms, railProjectOf, revealRailProject, selectRailProject, visibleProjects } from "./rail-store";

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

  it("a chat revealed in another project moves the pick to it; All stays All", () => {
    selectRailProject(null);
    revealRailProject("b");
    expect(getRailProject()).toBeNull();
    selectRailProject("a");
    revealRailProject("a");
    expect(getRailProject()).toBe("a");
    revealRailProject("b");
    expect(getRailProject()).toBe("b");
    selectRailProject(null);
  });
});

describe("projectMonograms", () => {
  it("one lowercase letter each, a later word's letter when the first is taken", () => {
    expect(projectMonograms(["aftermath", "posely-backend", "aftermath-web"])).toEqual(["a", "p", "w"]);
    expect(projectMonograms(["Comet", "comet"])).toEqual(["c", "c"]);
    expect(projectMonograms(["--"])).toEqual(["?"]);
  });
});
