import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  EMPTY_WORKSPACE_STATE,
  PERSONAL_WORKSPACE,
  addOrganization,
  addProjectHint,
  boardCounts,
  boardWorkspaceOf,
  currentWorkspaceOf,
  followIntoOrganization,
  getWorkspaceState,
  moveBoardToWorkspace,
  parseWorkspaceState,
  projectsInWorkspace,
  removeOrganization,
  resetWorkspaceStateForTests,
  selectWorkspace,
  setOrganizationLogo,
  syncOrganizations,
  workspaceDetail,
  workspaceLetter,
  workspacesOf,
  type WorkspaceState,
} from "./workspace-store";

const acme = { id: "acme", name: "Acme", organization: true } as const;
const withAcme: WorkspaceState = { organizations: [acme], current: "personal", boards: { b: "acme" } };
const p = (id: string) => ({ project: { id } });

afterEach(() => resetWorkspaceStateForTests());

describe("workspaces", () => {
  it("Personal is always there, after the organizations", () => {
    expect(workspacesOf(EMPTY_WORKSPACE_STATE)).toEqual([PERSONAL_WORKSPACE]);
    expect(workspacesOf(withAcme).map((w) => w.name)).toEqual(["Acme", "Personal"]);
    expect(PERSONAL_WORKSPACE.organization).toBe(false);
  });

  it("an unknown current workspace reads as Personal", () => {
    expect(currentWorkspaceOf({ ...withAcme, current: "gone" })).toBe(PERSONAL_WORKSPACE);
    expect(currentWorkspaceOf({ ...withAcme, current: "acme" }).name).toBe("Acme");
  });

  it("a local board lives in Personal; a shared one in its organization", () => {
    expect(boardWorkspaceOf(withAcme, "a")).toBe(PERSONAL_WORKSPACE);
    expect(boardWorkspaceOf(withAcme, "b").id).toBe("acme");
    // A board shared into an organization this Mac no longer knows falls back to Personal.
    expect(boardWorkspaceOf({ ...withAcme, organizations: [] }, "b")).toBe(PERSONAL_WORKSPACE);
  });

  it("shows only the current workspace's boards", () => {
    const all = [p("a"), p("b"), p("c")];
    expect(projectsInWorkspace(all, withAcme, "personal")).toEqual([p("a"), p("c")]);
    expect(projectsInWorkspace(all, withAcme, "acme")).toEqual([p("b")]);
  });

  it("counts boards per workspace and words them", () => {
    const counts = boardCounts(withAcme, ["a", "b", "c"]);
    expect(counts.get("personal")).toBe(2);
    expect(counts.get("acme")).toBe(1);
    expect(workspaceDetail(PERSONAL_WORKSPACE, 2)).toBe("Only you · 2 projects");
    expect(workspaceDetail(acme, 0)).toBe("1 member · no projects");
    expect(workspaceDetail(acme, 1)).toBe("1 member · 1 project");
    expect(workspaceDetail({ ...acme, members: 5 }, 2)).toBe("5 members · 2 projects");
  });

  it("letters: an organization's initial; Personal shows yours", () => {
    expect(workspaceLetter(acme, "Furkan")).toBe("A");
    expect(workspaceLetter(PERSONAL_WORKSPACE, "furkan")).toBe("F");
    expect(workspaceLetter(PERSONAL_WORKSPACE, null)).toBe("P");
    expect(workspaceLetter(PERSONAL_WORKSPACE, "  ")).toBe("P");
  });

  it("Add project from an organization says the board is local", () => {
    expect(addProjectHint(false)).toBe("Add project");
    expect(addProjectHint(true)).toBe("Add project (only on this Mac, in Personal)");
  });
});

describe("parseWorkspaceState", () => {
  it("reads nothing or garbage as Personal only", () => {
    expect(parseWorkspaceState(null)).toEqual(EMPTY_WORKSPACE_STATE);
    expect(parseWorkspaceState("{not json")).toEqual(EMPTY_WORKSPACE_STATE);
    expect(parseWorkspaceState("[]")).toEqual(EMPTY_WORKSPACE_STATE);
  });

  it("keeps valid organizations and drops bad rows, duplicates and dangling boards", () => {
    const raw = JSON.stringify({
      organizations: [
        { id: "acme", name: " Acme ", members: 5 },
        { id: "globex", name: "Globex", members: -1 },
        { id: "acme", name: "Dup" },
        { id: "personal", name: "Fake" },
        { id: "x", name: "" },
        { name: "No id" },
      ],
      current: "acme",
      boards: { b: "acme", c: "gone", d: 3 },
    });
    expect(parseWorkspaceState(raw)).toEqual({
      organizations: [
        { id: "acme", name: "Acme", organization: true, members: 5 },
        { id: "globex", name: "Globex", organization: true },
      ],
      current: "acme",
      boards: { b: "acme" },
    });
  });

  it("an unknown current reads as Personal", () => {
    expect(parseWorkspaceState(JSON.stringify({ current: "gone" })).current).toBe("personal");
  });
});

describe("actions", () => {
  it("adds an organization, switches to it and moves a board in and back out", () => {
    const org = addOrganization("  Acme ", "acme");
    expect(org).toEqual(acme);
    expect(addOrganization("Again", "acme")).toEqual(acme);
    selectWorkspace("acme");
    expect(currentWorkspaceOf(getWorkspaceState()).id).toBe("acme");
    selectWorkspace("nowhere");
    expect(getWorkspaceState().current).toBe("acme");
    moveBoardToWorkspace("b", "acme");
    expect(getWorkspaceState().boards).toEqual({ b: "acme" });
    moveBoardToWorkspace("b", "nowhere");
    expect(getWorkspaceState().boards).toEqual({ b: "acme" });
    moveBoardToWorkspace("b", "personal");
    expect(getWorkspaceState().boards).toEqual({});
  });

  it("an organization needs a name", () => {
    expect(() => addOrganization("  ")).toThrow();
  });
});

describe("organization logo (P8c)", () => {
  const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  it("keeps a stored raster logo and drops anything else", () => {
    const raw = (logo: string) => JSON.stringify({ organizations: [{ id: "acme", name: "Acme", logo }], current: "acme", boards: {} });
    expect(parseWorkspaceState(raw(PNG)).organizations[0]?.logo).toBe(PNG);
    expect(parseWorkspaceState(raw("https://evil.example/x.png")).organizations[0]?.logo).toBeUndefined();
    expect(parseWorkspaceState(raw("data:image/svg+xml;base64,PHN2Zy8+")).organizations[0]?.logo).toBeUndefined();
  });
  it("sets and clears a logo; an invalid one is ignored", () => {
    resetWorkspaceStateForTests(withAcme);
    setOrganizationLogo("acme", PNG);
    expect(getWorkspaceState().organizations[0]?.logo).toBe(PNG);
    setOrganizationLogo("acme", "data:image/png;base64,AAAA");
    expect(getWorkspaceState().organizations[0]?.logo).toBe(PNG);
    setOrganizationLogo("acme", null);
    expect(getWorkspaceState().organizations[0]?.logo).toBeUndefined();
  });
});

describe("organizations the cloud lists", () => {
  it("adds the ones this Mac did not know and updates the others, keeping projects and the address", () => {
    resetWorkspaceStateForTests({ organizations: [{ ...acme, id: "t-1", address: "acme" }], current: "t-1", boards: { b: "t-1" } });
    syncOrganizations([
      { id: "t-1", name: "Acme Inc", members: 3 },
      { id: "t-2", name: "Globex", members: 2 },
    ]);
    expect(getWorkspaceState()).toEqual({
      organizations: [
        { id: "t-1", name: "Acme Inc", organization: true, address: "acme", members: 3 },
        { id: "t-2", name: "Globex", organization: true, members: 2 },
      ],
      current: "t-1",
      boards: { b: "t-1" },
    });
  });
  it("does not add one twice under the name of an organization made on this Mac only, and removes none", () => {
    resetWorkspaceStateForTests({ organizations: [acme, { id: "t-9", name: "Old", organization: true }], current: "acme", boards: {} });
    syncOrganizations([{ id: "t-1", name: "Acme", members: 1 }]);
    expect(getWorkspaceState().organizations.map((o) => o.id)).toEqual(["acme", "t-9"]);
  });
  it("a removed organization gives its projects back to Personal", () => {
    resetWorkspaceStateForTests({ ...withAcme, current: "acme" });
    removeOrganization("acme");
    expect(getWorkspaceState()).toEqual({ organizations: [], current: "personal", boards: {} });
  });
  it("a shared project moves into its organization, made if missing, and the panel follows", () => {
    followIntoOrganization("p1", { id: "t-1", name: "Acme" });
    expect(getWorkspaceState()).toEqual({ organizations: [{ id: "t-1", name: "Acme", organization: true }], current: "t-1", boards: { p1: "t-1" } });
  });
});
