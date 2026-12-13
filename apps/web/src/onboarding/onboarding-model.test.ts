import { ONBOARDING_DEFAULTS, type OnboardingPrefs } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { advance, dismiss, machineGroups, nearFolders, nextStep, onboardingView, previousStep, projectRows, restart, sameProgress, shownStep, visibleSteps } from "./onboarding-model";

const prefs = (over: Partial<OnboardingPrefs> = {}): OnboardingPrefs => ({ ...ONBOARDING_DEFAULTS, ...over });

describe("onboardingView", () => {
  it("opens on a first launch: nothing stored, no project", () => {
    expect(onboardingView({ prefs: prefs(), hasProjects: false, remoteWindow: false })).toBe("open");
  });
  it("only offers it to an existing user (projects already there)", () => {
    expect(onboardingView({ prefs: prefs(), hasProjects: true, remoteWindow: false })).toBe("offer");
  });
  it("reopens an unfinished setup, projects or not", () => {
    expect(onboardingView({ prefs: prefs({ status: "open", step: "project" }), hasProjects: true, remoteWindow: false })).toBe("open");
  });
  it("shows nothing once done (finished, skipped or the offer dismissed)", () => {
    expect(onboardingView({ prefs: prefs({ status: "done" }), hasProjects: false, remoteWindow: false })).toBe("hidden");
  });
  it("decides nothing before both snapshots", () => {
    expect(onboardingView({ prefs: null, hasProjects: false, remoteWindow: false })).toBe("hidden");
    expect(onboardingView({ prefs: prefs(), hasProjects: null, remoteWindow: false })).toBe("hidden");
  });
  it("never shows in a paired host's window", () => {
    expect(onboardingView({ prefs: prefs({ status: "open" }), hasProjects: false, remoteWindow: true })).toBe("hidden");
  });
});

describe("steps", () => {
  it("hides Sign in without an auth Worker", () => {
    expect(visibleSteps(true)).toEqual(["welcome", "agents", "machines", "project", "sign-in", "phone"]);
    expect(visibleSteps(false)).toEqual(["welcome", "agents", "machines", "project", "phone"]);
  });
  it("moves a stored hidden step on to the next shown one", () => {
    expect(shownStep("sign-in", visibleSteps(false))).toBe("phone");
    expect(shownStep("project", visibleSteps(false))).toBe("project");
  });
  it("walks forward and back", () => {
    const steps = visibleSteps(false);
    expect(nextStep("agents", steps)).toBe("machines");
    expect(nextStep("machines", steps)).toBe("project");
    expect(nextStep("project", steps)).toBe("phone");
    expect(nextStep("phone", steps)).toBeNull();
    expect(previousStep("phone", steps)).toBe("project");
    expect(previousStep("welcome", steps)).toBeNull();
  });
});

describe("progress", () => {
  const steps = visibleSteps(true);
  it("records a step gone through, not a skipped one", () => {
    const a = advance(prefs({ status: "open" }), "welcome", steps, true);
    expect(a).toEqual({ status: "open", step: "agents", finished: ["welcome"] });
    const b = advance(a, "agents", steps, false);
    expect(b).toEqual({ status: "open", step: "machines", finished: ["welcome"] });
  });
  it("is done past the last step, skipped or not", () => {
    expect(advance(prefs({ status: "open", step: "phone" }), "phone", steps, false).status).toBe("done");
    expect(advance(prefs({ status: "open", step: "phone" }), "phone", steps, true)).toEqual({ status: "done", step: "phone", finished: ["phone"] });
  });
  it("keeps the finished steps in order, once", () => {
    const p = prefs({ status: "open", step: "project", finished: ["agents", "welcome"] });
    expect(advance(p, "project", steps, true).finished).toEqual(["welcome", "agents", "project"]);
  });
  it("restarts at Welcome and dismisses for good", () => {
    expect(restart(prefs({ status: "done", step: "phone", finished: ["welcome"] }))).toEqual({ status: "open", step: "welcome", finished: ["welcome"] });
    expect(dismiss(prefs({ status: "open", step: "project" })).status).toBe("done");
    expect(dismiss(null)).toEqual({ status: "done", step: "welcome", finished: [] });
  });
  it("compares progress by value", () => {
    expect(sameProgress(prefs({ finished: ["welcome"] }), prefs({ finished: ["welcome"] }))).toBe(true);
    expect(sameProgress(prefs(), prefs({ step: "phone" }))).toBe(false);
  });
});

describe("machines", () => {
  it("groups this Mac, the other Macs and servers, and the cloud hosts", () => {
    const m = (id: string, kind: "this-mac" | "mac" | "cloud" | "server") => ({ id, kind });
    const g = machineGroups([m("c", "cloud"), m("a", "mac"), m("t", "this-mac"), m("s", "server")]);
    expect(g.thisMac?.id).toBe("t");
    expect(g.others.map((x) => x.id)).toEqual(["a", "s"]);
    expect(g.cloud.map((x) => x.id)).toEqual(["c"]);
    expect(machineGroups([]).thisMac).toBeNull();
  });
});

describe("projects", () => {
  const found = [
    { name: "api", path: "/code/api", remote: "github.com/acme/api" },
    { name: "web", path: "/code/web", remote: "github.com/acme/web" },
    { name: "notes", path: "/code/notes", remote: null },
  ];
  it("lists the added projects first, then the repositories not added yet", () => {
    const rows = projectRows([{ name: "web", path: "/code/web" }, { name: "old", path: "/elsewhere/old" }], found, []);
    expect(rows.map((r) => [r.name, r.added])).toEqual([
      ["web", true],
      ["old", true],
      ["api", false],
      ["notes", false],
    ]);
    expect(rows[0]!.remote).toBe("github.com/acme/web");
    expect(rows[1]!.remote).toBeNull();
  });
  it("names the organization whose board a repository joins", () => {
    const rows = projectRows([], found, [{ org: "Acme", remote: "github.com/acme/api" }]);
    expect(rows.map((r) => r.board)).toEqual(["Acme", null, null]);
  });
  it("looks beside the added projects", () => {
    expect(nearFolders(["/code/api", "/code/web/", "/x/y"])).toEqual(["/code", "/x"]);
    expect(nearFolders(["/top"])).toEqual([]);
  });
});
