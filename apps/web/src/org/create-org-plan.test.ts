import { afterEach, describe, expect, it } from "vite-plus/test";
import { getWorkspaceState, resetWorkspaceStateForTests, boardWorkspaceOf, currentWorkspaceOf, parseWorkspaceState } from "@/shell/workspace-store";
import { createOrganization } from "./create-org";
import { addressFromName, cleanAddress, doneSummary, finishCreateOrgPlan, nameStepProblem, toggleBoard } from "./create-org-plan";

afterEach(() => resetWorkspaceStateForTests());

describe("Create an organization: name and address", () => {
  it("makes the address from the name", () => {
    expect(addressFromName("Acme")).toBe("acme");
    expect(addressFromName("  Acme Robotics, Inc. ")).toBe("acme-robotics-inc");
    expect(addressFromName("Çağrı Şirketi")).toBe("cagri-sirketi");
    expect(addressFromName("---")).toBe("");
    expect(addressFromName("a".repeat(60))).toHaveLength(39);
  });

  it("keeps a typed address to what an address may hold", () => {
    expect(cleanAddress("Acme_Dev")).toBe("acmedev");
    expect(cleanAddress("https://getaftermath.co/acme")).toBe("acme");
    expect(cleanAddress("getaftermath.co/acme")).toBe("acme");
    expect(cleanAddress("acme-dev")).toBe("acme-dev");
  });

  it("asks for a name and a well-formed address", () => {
    expect(nameStepProblem("Acme", "acme")).toBeNull();
    expect(nameStepProblem(" ", "acme")).toEqual({ name: "Name the organization." });
    expect(nameStepProblem("Acme", "")).toEqual({ address: "Pick an address." });
    expect(nameStepProblem("Acme", "-acme")?.address).toBeDefined();
    expect(nameStepProblem("Acme", "acme-")?.address).toBeDefined();
    expect(nameStepProblem("Acme", "ac--me")?.address).toBeDefined();
    expect(nameStepProblem("x".repeat(101), "x")?.name).toBe("Up to 100 characters.");
  });
});

describe("Create an organization: invite and boards", () => {
  it("says who is invited and what to pick", () => {
    expect(doneSummary("Acme", 2, 3)).toBe("2 people to invite. Pick the boards that should live in Acme. The rest stay local on this Mac");
    expect(doneSummary("Acme", 1, 1)).toMatch(/^1 person to invite\. /);
    expect(doneSummary("Acme", 0, 0)).toMatch(/^There are no local boards to move/);
  });

  it("ticks and unticks a board", () => {
    expect(toggleBoard(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleBoard(["b"], "a")).toEqual(["b", "a"]);
  });

  it("trims the name it hands on", () => {
    expect(finishCreateOrgPlan({ name: " Acme ", address: "acme", joinDomain: null, invites: [], boards: [] }).name).toBe("Acme");
  });
});

describe("createOrganization", () => {
  it("adds the organization, moves the picked boards in and opens it", () => {
    const org = createOrganization({ name: "Acme", address: "acme", joinDomain: "acme.dev", invites: [], boards: ["p1"] });
    const state = getWorkspaceState();
    expect(org).toMatchObject({ name: "Acme", organization: true, address: "acme", joinDomain: "acme.dev", members: 1 });
    expect(currentWorkspaceOf(state).id).toBe(org.id);
    expect(boardWorkspaceOf(state, "p1").id).toBe(org.id);
    expect(boardWorkspaceOf(state, "p2").id).toBe("personal");
  });

  it("leaves the join domain out when it is off, and the store reads both back", () => {
    const org = createOrganization({ name: "Acme", address: "acme", joinDomain: null, invites: [], boards: [] });
    expect(org.joinDomain).toBeUndefined();
    const read = parseWorkspaceState(JSON.stringify(getWorkspaceState()));
    expect(read.organizations[0]).toEqual({ id: org.id, name: "Acme", organization: true, address: "acme", members: 1 });
  });
});
