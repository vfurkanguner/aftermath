import { describe, expect, it } from "vite-plus/test";
import { PERSONAL_WORKSPACE, projectMonograms, railProjectOf, railWorkspaces, visibleProjects } from "./rail-store";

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

describe("projectMonograms", () => {
  it("one lowercase letter each, a later word's letter when the first is taken", () => {
    expect(projectMonograms(["aftermath", "posely-backend", "aftermath-web"])).toEqual(["a", "p", "w"]);
    expect(projectMonograms(["Comet", "comet"])).toEqual(["c", "c"]);
    expect(projectMonograms(["--"])).toEqual(["?"]);
  });
});

describe("workspaces", () => {
  it("lists Personal until organizations exist", () => {
    expect(railWorkspaces()).toEqual([PERSONAL_WORKSPACE]);
    expect(PERSONAL_WORKSPACE.organization).toBe(false);
  });
});
