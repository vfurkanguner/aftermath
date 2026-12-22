import { ONBOARDING_DEFAULTS, type OnboardingPrefs } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  advance,
  agentState,
  dismiss,
  machineGroups,
  otherMachineMeta,
  nearFolders,
  nextStep,
  onboardingView,
  pickedWorkspace,
  previousStep,
  projectRows,
  restart,
  sameProgress,
  shownStep,
  visibleSteps,
  workEmailDomain,
} from "./onboarding-model";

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
    expect(visibleSteps(true)).toEqual(["welcome", "sign-in", "workspace", "agents", "machines", "project", "prefs", "phone"]);
    expect(visibleSteps(false)).toEqual(["welcome", "workspace", "agents", "machines", "project", "prefs", "phone"]);
  });
  it("moves a stored hidden step on to the next shown one", () => {
    expect(shownStep("sign-in", visibleSteps(false))).toBe("workspace");
    expect(shownStep("project", visibleSteps(false))).toBe("project");
  });
  it("walks forward and back", () => {
    const steps = visibleSteps(false);
    expect(nextStep("agents", steps)).toBe("machines");
    expect(nextStep("machines", steps)).toBe("project");
    expect(nextStep("project", steps)).toBe("prefs");
    expect(nextStep("prefs", steps)).toBe("phone");
    expect(nextStep("phone", steps)).toBeNull();
    expect(previousStep("phone", steps)).toBe("prefs");
    expect(previousStep("prefs", steps)).toBe("project");
    expect(previousStep("welcome", steps)).toBeNull();
  });
});

describe("progress", () => {
  const steps = visibleSteps(true);
  it("records a step gone through, not a skipped one", () => {
    const a = advance(prefs({ status: "open" }), "welcome", steps, true);
    expect(a).toEqual({ status: "open", step: "sign-in", finished: ["welcome"] });
    const b = advance(a, "sign-in", steps, false);
    expect(b).toEqual({ status: "open", step: "workspace", finished: ["welcome"] });
  });
  it("carries the workspace choice through every move", () => {
    const p = prefs({ status: "open", step: "workspace", workspace: "create" });
    expect(advance(p, "workspace", steps, true)).toEqual({ status: "open", step: "agents", finished: ["workspace"], workspace: "create" });
    expect(restart(p).workspace).toBe("create");
    expect(dismiss(p).workspace).toBe("create");
    expect(sameProgress(p, { ...p, workspace: "personal" })).toBe(false);
  });
  it("goes from the agents to the machines", () => {
    const b = advance(prefs({ status: "open", step: "agents" }), "agents", steps, false);
    expect(b).toEqual({ status: "open", step: "machines", finished: [] });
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

describe("the one-time offer", () => {
  it("stays up in the window that shows it, though it is stored done at once", () => {
    expect(onboardingView({ prefs: prefs({ status: "done" }), hasProjects: true, remoteWindow: false, offering: true })).toBe("offer");
  });
  it("is gone on the next launch, answered or not", () => {
    expect(onboardingView({ prefs: dismiss(prefs()), hasProjects: true, remoteWindow: false })).toBe("hidden");
  });
  it("never turns into the full setup once every project is removed", () => {
    expect(onboardingView({ prefs: dismiss(prefs()), hasProjects: false, remoteWindow: false })).toBe("hidden");
  });
  it("gives way to the steps once started", () => {
    expect(onboardingView({ prefs: restart(prefs()), hasProjects: true, remoteWindow: false, offering: true })).toBe("open");
  });
});

describe("workspace", () => {
  it("matches organizations by a work email's domain only", () => {
    expect(workEmailDomain("ayse@Acme.io")).toBe("acme.io");
    expect(workEmailDomain("ayse@gmail.com")).toBeNull();
    expect(workEmailDomain("ayse@icloud.com")).toBeNull();
    expect(workEmailDomain(null)).toBeNull();
    expect(workEmailDomain("no-at-sign")).toBeNull();
    expect(workEmailDomain("trailing@")).toBeNull();
  });
  it("picks Join when an organization matches, else Just me, unless the owner chose", () => {
    const acme = { name: "Acme", domain: "acme.io" };
    expect(pickedWorkspace(undefined, acme)).toBe("join");
    expect(pickedWorkspace(undefined, null)).toBe("personal");
    expect(pickedWorkspace("create", acme)).toBe("create");
    expect(pickedWorkspace("join", null)).toBe("personal");
  });
});

describe("agentState", () => {
  it("reads Claude Code from its accounts first, then from the PATH", () => {
    expect(agentState("claude", false, ["needs-login", "ok"])).toBe("ready");
    expect(agentState("claude", true, ["needs-login"])).toBe("needs-login");
    expect(agentState("claude", false, [])).toBe("missing");
    expect(agentState("claude", null, [])).toBe("checking");
    expect(agentState("claude", true, null)).toBe("checking");
  });
  it("reads Codex from its accounts too: Aftermath runs it", () => {
    expect(agentState("codex", false, ["ok"])).toBe("ready");
    expect(agentState("codex", true, ["unknown"])).toBe("needs-login");
    expect(agentState("codex", false, ["unknown"])).toBe("missing");
    expect(agentState("codex", true, null)).toBe("checking");
  });
  it("reads Antigravity and Muse from their accounts too: Aftermath runs them", () => {
    expect(agentState("antigravity", false, ["ok"])).toBe("ready");
    expect(agentState("antigravity", true, ["unknown"])).toBe("needs-login");
    expect(agentState("muse", false, ["ok"])).toBe("ready");
    expect(agentState("muse", true, ["unknown"])).toBe("needs-login");
  });
  it("shows the agents Aftermath can't run yet as found or not", () => {
    expect(agentState("gemini", false, null)).toBe("absent");
    expect(agentState("gemini", true, null)).toBe("found");
    expect(agentState("gemini", null, null)).toBe("checking");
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
  it("says who another machine is signed in as, then online or what the Machines view says", () => {
    expect(otherMachineMeta({ connected: true, route: "lan" }, "Signed in as a@acme.dev", "")).toBe("Signed in as a@acme.dev · online");
    expect(otherMachineMeta({ connected: false, route: null }, "Mac", "Not connected yet")).toBe("Mac · Not connected yet");
    expect(otherMachineMeta({ connected: true, route: null }, "Mac", "")).toBe("Mac");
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
    const rows = projectRows([], found, [{ org: "Acme", remote: "github.com/acme/api", cards: 15 }]);
    expect(rows.map((r) => r.board)).toEqual(["Acme", null, null]);
    expect(rows.map((r) => r.cards)).toEqual([15, null, null]);
  });
  it("looks beside the added projects", () => {
    expect(nearFolders(["/code/api", "/code/web/", "/x/y"])).toEqual(["/code", "/x"]);
    expect(nearFolders(["/top"])).toEqual([]);
  });
});
