import { describe, expect, it } from "vite-plus/test";
import {
  addInvites,
  defaultWhere,
  finishPlan,
  initialFromShared,
  workspacesFromTeams,
  INVITES_MAX,
  invitesToShare,
  ORG_NAME_MAX,
  parseEmails,
  removeInvite,
  setInviteRole,
  whereName,
  whereProblem,
  type Workspace,
} from "./share-plan";

const ACME: Workspace = { kind: "org", id: "t-acme", name: "Acme", members: 4 };
const PERSONAL: Workspace = { kind: "personal" };

describe("parseEmails", () => {
  it("splits on commas, semicolons and spaces, lower-cases and drops repeats", () => {
    expect(parseEmails(" Ada@Acme.com, bob@acme.com;ada@acme.com\n<cy@x.io>")).toEqual({
      emails: ["ada@acme.com", "bob@acme.com", "cy@x.io"],
      invalid: [],
    });
  });
  it("keeps what is not an address apart", () => {
    expect(parseEmails("ada@acme.com bob nope@x")).toEqual({ emails: ["ada@acme.com"], invalid: ["bob", "nope@x"] });
  });
});

describe("addInvites", () => {
  it("adds new addresses with the role and re-roles one already there, in place", () => {
    const a = addInvites([], "ada@acme.com bob@acme.com", "member").invites;
    const b = addInvites(a, "ADA@acme.com", "admin").invites;
    expect(b).toEqual([
      { email: "ada@acme.com", role: "admin" },
      { email: "bob@acme.com", role: "member" },
    ]);
  });
  it("never invites the person sharing", () => {
    expect(addInvites([], "me@acme.com, ada@acme.com", "member", "Me@Acme.com").invites).toEqual([{ email: "ada@acme.com", role: "member" }]);
  });
  it("stops at the cap and says so", () => {
    const many = Array.from({ length: INVITES_MAX }, (_, i) => ({ email: `p${i}@x.io`, role: "viewer" as const }));
    const r = addInvites(many, "late@x.io", "member");
    expect(r.invites).toHaveLength(INVITES_MAX);
    expect(r.full).toBe(true);
  });
  it("changes and removes one invite", () => {
    const list = addInvites([], "ada@acme.com bob@acme.com", "member").invites;
    expect(setInviteRole(list, "bob@acme.com", "viewer")[1]).toEqual({ email: "bob@acme.com", role: "viewer" });
    expect(removeInvite(list, "ada@acme.com")).toEqual([{ email: "bob@acme.com", role: "member" }]);
  });
});

describe("where the board lives", () => {
  it("defaults to the first organization, else Personal", () => {
    expect(defaultWhere([PERSONAL, ACME])).toEqual({ kind: "org", id: "t-acme" });
    expect(defaultWhere([PERSONAL])).toEqual({ kind: "personal" });
  });
  it("needs a name for a new organization, within the limit", () => {
    expect(whereProblem({ kind: "new", name: "  " }, [])).toBe("Name the organization.");
    expect(whereProblem({ kind: "new", name: "x".repeat(ORG_NAME_MAX + 1) }, [])).toBe(`Up to ${ORG_NAME_MAX} characters.`);
    expect(whereProblem({ kind: "new", name: " Initech " }, [])).toBeNull();
  });
  it("refuses an organization the person is not in, and nothing picked", () => {
    expect(whereProblem({ kind: "org", id: "t-gone" }, [PERSONAL, ACME])).not.toBeNull();
    expect(whereProblem(null, [PERSONAL])).not.toBeNull();
    expect(whereProblem({ kind: "org", id: "t-acme" }, [PERSONAL, ACME])).toBeNull();
  });
  it("names the workspace", () => {
    expect(whereName({ kind: "org", id: "t-acme" }, [ACME])).toBe("Acme");
    expect(whereName({ kind: "personal" }, [ACME])).toBe("Personal");
    expect(whereName({ kind: "new", name: " Initech " }, [])).toBe("Initech");
  });
});

describe("finishPlan", () => {
  it("trims a new organization's name and turns open-to-org off for Personal", () => {
    const base = { invites: [], openToOrg: true, agentPickup: "assigned", mergeApprovers: "owner" } as const;
    expect(finishPlan({ ...base, where: { kind: "new", name: " Initech " } })).toMatchObject({ where: { kind: "new", name: "Initech" }, openToOrg: true });
    expect(finishPlan({ ...base, where: { kind: "personal" } }).openToOrg).toBe(false);
  });
});

describe("invitesToShare", () => {
  const ada = { email: "ada@acme.com", role: "member" as const };
  it("adds chips and typed addresses never confirmed with Invite", () => {
    expect(invitesToShare([ada], ["bob@acme.com"], "cy@acme.com", "admin")).toEqual({
      invites: [ada, { email: "bob@acme.com", role: "admin" }, { email: "cy@acme.com", role: "admin" }],
      invalid: [],
      full: false,
      blocked: false,
    });
  });
  it("nothing pending: the invites as they are", () => {
    const invites = [ada];
    expect(invitesToShare(invites, [], "  ", "member").invites).toBe(invites);
  });
  it("blocks on what is not an address, or past the limit", () => {
    expect(invitesToShare([], [], "bob", "member")).toMatchObject({ invalid: ["bob"], blocked: true });
    const many = Array.from({ length: INVITES_MAX }, (_, i) => ({ email: `p${i}@acme.com`, role: "member" as const }));
    expect(invitesToShare(many, ["new@acme.com"], "", "member")).toMatchObject({ full: true, blocked: true });
  });
});

describe("the account's organizations", () => {
  const team = (teamId: string, name: string, permissions: string[], members: number) => ({ teamId, name, permissions, members: Array.from({ length: members }, () => ({})) });

  it("lists those whose role may share a board (owners, admins), then Personal", () => {
    const list = workspacesFromTeams([team("t-1", "Acme", ["project.read", "board.manage"], 3), team("t-2", "Lab", ["project.read"], 5)]);
    expect(list).toEqual([{ kind: "org", id: "t-1", name: "Acme", members: 3 }, { kind: "personal" }]);
    expect(defaultWhere(list)).toEqual({ kind: "org", id: "t-1" });
    expect(workspacesFromTeams([])).toEqual([{ kind: "personal" }]);
  });

  it("a shared board reopens on its organization with the saved options, or the defaults", () => {
    expect(initialFromShared("t-1", { openToOrg: false, agentPickup: "any", mergeApprovers: "anyone" })).toEqual({
      where: { kind: "org", id: "t-1" },
      openToOrg: false,
      agentPickup: "any",
      mergeApprovers: "anyone",
    });
    expect(initialFromShared("t-1", undefined)).toEqual({ where: { kind: "org", id: "t-1" }, openToOrg: true, agentPickup: "assigned", mergeApprovers: "owner" });
  });
});
