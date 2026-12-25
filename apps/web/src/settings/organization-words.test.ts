import { expandRole, type Team } from "@aftermath/contracts";
import { describe, expect, it } from "vite-plus/test";
import { canManageMembers, invitedAgo, inviteLinkLine, leaveBody, leaveStep, linkExpiresIn, memberName, offerableProjects, policyRows, projectsLine, roleChoices, teamLine, teamProjectsOf } from "./organization-words";

const web = { hostId: "c-1", projectId: "web", name: "Web app" };
const api = { hostId: "c-1", projectId: "api", name: "API" };

const team = (permissions: string[], extra: Partial<Team> = {}): Team => ({
  teamId: "t-1",
  name: "Acme",
  role: "owner",
  permissions,
  members: [
    { accountId: "a", email: "ada@acme.dev", role: "owner", permissions: expandRole("owner"), projects: [] },
    { accountId: "b", email: "bob@acme.dev", role: "viewer", permissions: ["project.read"], projects: [web] },
  ],
  invites: [
    { inviteId: "i-1", email: "cy@acme.dev", accountId: null, role: "member", permissions: ["project.read", "project.write"], projects: [api, web], status: "pending", sentAt: 1, sends: 1 },
  ],
  ...extra,
});

describe("organization words", () => {
  it("offers only the presets the caller holds", () => {
    expect(roleChoices(team(expandRole("owner")))).toEqual(["owner", "admin", "member", "viewer"]);
    expect(roleChoices(team(expandRole("admin"), { role: "admin" }))).toEqual(["admin", "member", "viewer"]);
    expect(roleChoices(team(expandRole("viewer"), { role: "viewer" }))).toEqual(["viewer"]);
  });

  it("lets only members.manage invite and change people", () => {
    expect(canManageMembers(team(expandRole("admin")))).toBe(true);
    expect(canManageMembers(team(expandRole("member")))).toBe(false);
  });

  it("says who is here and what the caller is", () => {
    expect(teamLine(team(expandRole("owner")))).toBe("2 members · 1 invited · you are an owner");
    expect(teamLine(team(expandRole("viewer"), { role: "viewer", invites: [] }))).toBe("2 members · you are a viewer");
  });

  it("offers each project the team knows once, by name", () => {
    expect(teamProjectsOf(team(expandRole("owner")))).toEqual([api, web]);
  });

  it("names what a member may reach", () => {
    expect(projectsLine(expandRole("owner"), [])).toBe("Every project");
    expect(projectsLine(["project.read"], [web])).toBe("Web app");
    expect(projectsLine(["project.read"], [])).toBe("No projects yet");
  });

  it("leaving: the only owner names the next one first, anyone else just leaves", () => {
    const acme = team(expandRole("owner"));
    const [ada, bob] = acme.members as [Team["members"][number], Team["members"][number]];
    expect(leaveStep(acme, ada)).toEqual({ kind: "choose-owner", from: [bob] });
    expect(leaveStep(acme, bob)).toEqual({ kind: "ready" });
    expect(leaveStep({ ...acme, members: [ada] }, ada)).toEqual({ kind: "alone" });
    expect(leaveStep({ ...acme, members: [ada, { ...bob, role: "owner", permissions: expandRole("owner") }] }, ada)).toEqual({ kind: "ready" });
    expect(leaveBody(2)).toBe("You lose access to its 2 projects. The code on this Mac stays.");
    expect(leaveBody(1)).toContain("its project.");
  });

  it("marks the signed-in account", () => {
    const t = team(expandRole("owner"));
    expect(memberName(t.members[0]!, "ADA@acme.dev")).toBe("ada@acme.dev (you)");
    expect(memberName(t.members[1]!, "ada@acme.dev")).toBe("bob@acme.dev");
  });

  it("reads the team policy as agent rules", () => {
    expect(policyRows(undefined)).toEqual([]);
    expect(policyRows({ teamId: "t-1", version: 1, locked: ["power.keepAwake"], allowedModels: ["claude-sonnet-*"], minAppVersion: "1.2" })).toEqual([
      { label: "Models agents may run", value: "claude-sonnet-*" },
      { label: "Oldest Aftermath allowed", value: "1.2" },
      { label: "Settings the organization fixes", value: "Keep the Mac awake" },
    ]);
  });

  it("offers the hosts' projects, then the ones only the team knows, once each", () => {
    const renamed = { ...web, name: "Web" };
    expect(offerableProjects([renamed], [web, api])).toEqual([api, renamed]);
    expect(offerableProjects([], [])).toEqual([]);
  });
});

describe("invite link words (P8c)", () => {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0);
  const at = (ms: number) => Math.floor((now + ms) / 1000);
  it("says when a waiting invite was sent", () => {
    expect(invitedAgo(at(-60_000), now)).toBe("Invited today");
    expect(invitedAgo(at(-86_400_000 - 1000), now)).toBe("Invited yesterday");
    expect(invitedAgo(at(-2 * 86_400_000 - 1000), now)).toBe("Invited 2 days ago");
    expect(invitedAgo(null, now)).toBe("Invited");
  });
  it("says how long the link lives", () => {
    expect(linkExpiresIn(at(7 * 86_400_000), now)).toBe("expires in 7 days");
    expect(linkExpiresIn(at(5 * 3_600_000 + 10), now)).toBe("expires in 5 hours");
    expect(linkExpiresIn(at(20 * 60_000), now)).toBe("expires in under an hour");
    expect(linkExpiresIn(at(-1000), now)).toBe("expired");
  });
  it("names the role, the expiry and how often it was used", () => {
    expect(inviteLinkLine({ role: "member", expiresAt: at(7 * 86_400_000), uses: 0 }, now)).toBe("Joins as a Member · expires in 7 days");
    expect(inviteLinkLine({ role: "viewer", expiresAt: at(86_400_000), uses: 2 }, now)).toBe("Joins as a Viewer · expires in 24 hours · used twice");
  });
});
