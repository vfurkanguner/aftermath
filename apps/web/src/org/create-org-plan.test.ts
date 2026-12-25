import { afterEach, describe, expect, it } from "vite-plus/test";
import { getWorkspaceState, resetWorkspaceStateForTests, boardWorkspaceOf, currentWorkspaceOf, parseWorkspaceState } from "@/shell/workspace-store";
import { TeamRequestFailed } from "@aftermath/contracts";
import { addOrganization, moveBoardToWorkspace, selectWorkspace } from "@/shell/workspace-store";
import { cloudFailureOf, createCloudOrganization, linkLocalOrganization, moveOrganizationToCloud, openOrganization, type OrgCloud, ORG_CLOUD_COPY, sendOrgInvites } from "./create-org";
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
    expect(doneSummary("Acme", 2, 3)).toBe("2 people invited. Pick the projects to keep under Acme on this Mac. Your team sees a project once you share it");
    expect(doneSummary("Acme", 1, 1)).toMatch(/^1 person invited\. /);
    expect(doneSummary("Acme", 0, 0)).toMatch(/^You have no projects to move yet/);
  });

  it("ticks and unticks a board", () => {
    expect(toggleBoard(["a", "b"], "a")).toEqual(["b"]);
    expect(toggleBoard(["b"], "a")).toEqual(["b", "a"]);
  });

  it("trims the name it hands on", () => {
    expect(finishCreateOrgPlan({ name: " Acme ", address: "acme", joinDomain: null, invites: [], boards: [] }).name).toBe("Acme");
  });
});

const LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==";
const refused = (reason: "not-signed-in" | "refused" | "unavailable", message = "") => new TeamRequestFailed({ reason, status: reason === "refused" ? 409 : 0, message });

/** A stand-in cloud: records its calls; each answer can be set. */
const fakeCloud = (answers: Partial<{ create: unknown; logo: unknown; invite: (email: string) => unknown }> = {}) => {
  const calls: string[] = [];
  const cloud: OrgCloud = {
    createTeam: async (name) => {
      calls.push(`create ${name}`);
      return answers.create === undefined ? { ok: true, value: { teamId: "t-acme", name } } : { ok: false, error: answers.create };
    },
    setTeamLogo: async (teamId, logo) => {
      calls.push(`logo ${teamId}`);
      return answers.logo === undefined ? { ok: true, value: { logo } } : { ok: false, error: answers.logo };
    },
    inviteToTeam: async (teamId, email, role) => {
      calls.push(`invite ${teamId} ${email} ${role}`);
      const error = answers.invite?.(email);
      return error === undefined ? { ok: true, value: { sent: true } } : { ok: false, error };
    },
  };
  return { cloud, calls };
};

describe("Create an organization in the cloud (P8e)", () => {
  it("makes it in the cloud with its logo, then links this Mac's workspace to the cloud id", async () => {
    const { cloud, calls } = fakeCloud();
    const made = await createCloudOrganization({ name: " Acme ", logo: LOGO }, cloud);
    expect(made).toEqual({ ok: true, teamId: "t-acme", name: "Acme", logo: LOGO });
    expect(calls).toEqual(["create Acme", "logo t-acme"]);
    if (!made.ok) return;
    const org = linkLocalOrganization(made, { address: "acme", joinDomain: "acme.dev" });
    expect(org).toEqual({ id: "t-acme", name: "Acme", organization: true, address: "acme", joinDomain: "acme.dev", members: 1, logo: LOGO });
    // Linked, not yet current: the dialog's end opens it with the boards picked.
    expect(currentWorkspaceOf(getWorkspaceState()).id).toBe("personal");
    openOrganization("t-acme", ["p1"]);
    const state = getWorkspaceState();
    expect(currentWorkspaceOf(state).id).toBe("t-acme");
    expect(boardWorkspaceOf(state, "p1").id).toBe("t-acme");
    expect(boardWorkspaceOf(state, "p2").id).toBe("personal");
    expect(parseWorkspaceState(JSON.stringify(state)).organizations[0]?.id).toBe("t-acme");
  });

  it("signed out, offline or refused: says why, and makes nothing (no logo call, no workspace)", async () => {
    for (const [error, expected] of [
      [refused("not-signed-in", "Sign in to Aftermath to see your organizations."), { signIn: true, message: ORG_CLOUD_COPY.signIn }],
      [refused("unavailable", "x"), { signIn: false, message: ORG_CLOUD_COPY.offline }],
      [refused("refused", "You own as many organizations as one account can. Leave or hand over one first."), { signIn: false, message: "You own as many organizations as one account can. Leave or hand over one first." }],
      [{ _tag: "Disconnected" }, { signIn: false, message: ORG_CLOUD_COPY.disconnected }],
      [{ _tag: "Defect" }, { signIn: false, message: ORG_CLOUD_COPY.failed }],
    ] as const) {
      const { cloud, calls } = fakeCloud({ create: error });
      expect(await createCloudOrganization({ name: "Acme", logo: LOGO }, cloud)).toEqual({ ok: false, ...expected });
      expect(calls).toEqual(["create Acme"]);
    }
    expect(getWorkspaceState().organizations).toEqual([]);
  });

  it("a logo the cloud refuses leaves the organization made, without a logo, and says so", async () => {
    const { cloud } = fakeCloud({ logo: refused("refused", "A logo is at most 64 KB.") });
    const made = await createCloudOrganization({ name: "Acme", logo: LOGO }, cloud);
    expect(made).toEqual({ ok: true, teamId: "t-acme", name: "Acme", logoProblem: ORG_CLOUD_COPY.logoNotSaved("A logo is at most 64 KB.") });
  });

  it("sends the invites one by one and names the ones that failed", async () => {
    const { cloud, calls } = fakeCloud({ invite: (email) => (email === "b@x.dev" ? refused("refused", "They are already a member.") : undefined) });
    const r = await sendOrgInvites(
      "t-acme",
      [
        { email: "a@x.dev", role: "member" },
        { email: "b@x.dev", role: "admin" },
      ],
      cloud,
    );
    expect(r).toEqual({ sent: ["a@x.dev"], failed: [{ email: "b@x.dev", message: "They are already a member." }] });
    expect(calls).toEqual(["invite t-acme a@x.dev member", "invite t-acme b@x.dev admin"]);
  });

  it("cloudFailureOf: a refusal with no words gets the general line", () => {
    expect(cloudFailureOf(refused("refused", " "))).toEqual({ signIn: false, message: ORG_CLOUD_COPY.failed });
    expect(cloudFailureOf(undefined)).toEqual({ signIn: false, message: ORG_CLOUD_COPY.failed });
  });
});

describe("Move to the cloud (P8e)", () => {
  it("makes the cloud organization and moves the local one, its boards and the current pick, to its id", async () => {
    const local = addOrganization("Initech", "local-1", { logo: LOGO, members: 1 });
    moveBoardToWorkspace("p1", "local-1");
    selectWorkspace("local-1");
    const { cloud, calls } = fakeCloud();
    const made = await moveOrganizationToCloud(local, cloud);
    expect(made).toMatchObject({ ok: true, teamId: "t-acme" });
    expect(calls).toEqual(["create Initech", "logo t-acme"]);
    const state = getWorkspaceState();
    expect(state.organizations.map((o) => [o.id, o.name, o.logo])).toEqual([["t-acme", "Initech", LOGO]]);
    expect(state.current).toBe("t-acme");
    expect(boardWorkspaceOf(state, "p1").id).toBe("t-acme");
  });

  it("a refused move changes nothing here", async () => {
    const local = addOrganization("Initech", "local-1");
    moveBoardToWorkspace("p1", "local-1");
    const { cloud } = fakeCloud({ create: refused("unavailable") });
    expect(await moveOrganizationToCloud(local, cloud)).toMatchObject({ ok: false });
    expect(getWorkspaceState().organizations.map((o) => o.id)).toEqual(["local-1"]);
    expect(boardWorkspaceOf(getWorkspaceState(), "p1").id).toBe("local-1");
  });

  it("a cloud id this Mac already knows is not moved onto: it says so", async () => {
    const local = addOrganization("Initech", "local-1");
    addOrganization("Acme", "t-acme");
    const { cloud } = fakeCloud();
    expect(await moveOrganizationToCloud(local, cloud)).toEqual({ ok: false, signIn: false, message: ORG_CLOUD_COPY.notMoved("Initech") });
    expect(getWorkspaceState().organizations.map((o) => o.id)).toEqual(["local-1", "t-acme"]);
  });
});
