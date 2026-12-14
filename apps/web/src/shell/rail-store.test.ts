import { afterEach, describe, expect, it, vi } from "vite-plus/test";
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

describe("the pick follows the active chat", () => {
  /** A localStorage that outlives a module reload: one "relaunch" of the app. */
  const memoryStorage = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, String(v)),
      removeItem: (k: string) => void m.delete(k),
    };
  };
  const launch = async () => {
    vi.resetModules();
    return import("./rail-store");
  };
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a pick of another project than the open chat's survives a restart", async () => {
    vi.stubGlobal("localStorage", memoryStorage());
    // Chat x (project a) is open; the owner picks project b, then quits.
    let rail = await launch();
    rail.followActiveChat("x", "a");
    rail.selectRailProject("b");
    expect(rail.getRailProject()).toBe("b");
    // Relaunch: the projects load before the dock restores chat x.
    rail = await launch();
    expect(rail.getRailProject()).toBe("b");
    rail.followActiveChat(null, undefined);
    rail.followActiveChat("x", "a");
    expect(rail.getRailProject()).toBe("b");
    // Another chat of project a opened afterwards moves the pick there, as during the session.
    rail.followActiveChat("y", "a");
    expect(rail.getRailProject()).toBe("a");
  });

  it("a chat opened outside the pick moves the pick; one inside it, or All, does not", async () => {
    vi.stubGlobal("localStorage", memoryStorage());
    const rail = await launch();
    rail.followActiveChat("x", "a");
    rail.selectRailProject("b");
    rail.followActiveChat("z", "b");
    expect(rail.getRailProject()).toBe("b");
    // Back to x: the pick was made beside x, but a chat inside the pick was open since.
    rail.followActiveChat("x", "a");
    expect(rail.getRailProject()).toBe("a");
    rail.selectRailProject(null);
    rail.followActiveChat("z", "b");
    expect(rail.getRailProject()).toBeNull();
  });
});

describe("projectMonograms", () => {
  it("one lowercase letter each, a later word's letter when the first is taken", () => {
    expect(projectMonograms(["aftermath", "posely-backend", "aftermath-web"])).toEqual(["a", "p", "w"]);
    expect(projectMonograms(["Comet", "comet"])).toEqual(["c", "c"]);
    expect(projectMonograms(["--"])).toEqual(["?"]);
  });
});
