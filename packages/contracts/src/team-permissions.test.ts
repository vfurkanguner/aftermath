import { describe, expect, test } from "vite-plus/test";
import { REMOTE_ACCESS } from "./access.js";
import {
  BOARD_MANAGE_TAGS,
  consentLines,
  decodePermissions,
  encodePermissions,
  expandRole,
  hasPermission,
  normalizePermissions,
  PERMISSIONS,
  PROJECT_READ_TAGS,
  presetOf,
  projectPart,
  projectPermissionFor,
  ROLE_PRESETS,
} from "./team-permissions.js";

describe("roles are presets that expand to permissions", () => {
  test("each preset's permissions", () => {
    expect(expandRole("owner")).toEqual([...PERMISSIONS]);
    expect(expandRole("admin")).toEqual(["project.read", "project.write", "board.manage", "machines.manage", "members.manage"]);
    expect(expandRole("member")).toEqual(["project.read", "project.write"]);
    expect(expandRole("viewer")).toEqual(["project.read"]);
  });

  test("each preset is found again from its permissions; anything else is custom", () => {
    for (const role of ROLE_PRESETS) expect(presetOf(expandRole(role))).toBe(role);
    expect(presetOf(["project.read", "billing"])).toBe("custom");
    expect(presetOf([])).toBe("custom");
  });

  test("presets are ordered: each holds everything the next one down holds", () => {
    const [owner, admin, member, viewer] = ROLE_PRESETS.map(expandRole);
    expect(admin!.every((p) => owner!.includes(p))).toBe(true);
    expect(member!.every((p) => admin!.includes(p))).toBe(true);
    expect(viewer!.every((p) => member!.includes(p))).toBe(true);
  });

  test("expanding twice gives separate arrays (a caller may change one)", () => {
    const a = expandRole("member");
    a.push("billing");
    expect(expandRole("member")).toEqual(["project.read", "project.write"]);
  });
});

describe("permission sets", () => {
  test("unknown entries are dropped, duplicates kept once, order fixed", () => {
    expect(normalizePermissions(["billing", "project.read", "nope", "billing", 3])).toEqual(["project.read", "billing"]);
  });

  test("writing implies reading; managing the board implies writing", () => {
    expect(normalizePermissions(["project.write"])).toEqual(["project.read", "project.write"]);
    expect(normalizePermissions(["board.manage"])).toEqual(["project.read", "project.write", "board.manage"]);
    expect(hasPermission(["board.manage"], "project.read")).toBe(true);
    expect(hasPermission(["project.read"], "project.write")).toBe(false);
  });

  test("stored form round-trips; nothing stored is nothing allowed", () => {
    expect(decodePermissions(encodePermissions(expandRole("admin")))).toEqual(expandRole("admin"));
    expect(decodePermissions(null)).toEqual([]);
    expect(decodePermissions("  ")).toEqual([]);
  });

  test("a grant keeps only the project part", () => {
    expect(projectPart(expandRole("owner"))).toEqual(["project.read", "project.write", "board.manage"]);
    expect(projectPart(["billing"])).toEqual([]);
  });
});

describe("every project RPC needs a project permission", () => {
  const projectTags = Object.entries(REMOTE_ACCESS)
    .filter(([, cls]) => cls.kind === "project")
    .map(([tag]) => tag);

  test("the read and board lists name only project RPCs (no stale entries)", () => {
    for (const tag of [...PROJECT_READ_TAGS, ...BOARD_MANAGE_TAGS]) expect(projectTags).toContain(tag);
  });

  test("reads need project.read; runs and changes need project.write; board settings need board.manage", () => {
    expect(projectPermissionFor("SubscribeThread")).toBe("project.read");
    expect(projectPermissionFor("WatchBoard")).toBe("project.read");
    expect(projectPermissionFor("GetDiff")).toBe("project.read");
    expect(projectPermissionFor("SendMessage")).toBe("project.write");
    expect(projectPermissionFor("CreateThread")).toBe("project.write");
    expect(projectPermissionFor("OpenTerminal")).toBe("project.write");
    expect(projectPermissionFor("WriteTerminal")).toBe("project.write");
    expect(projectPermissionFor("RespondToApproval")).toBe("project.write");
    expect(projectPermissionFor("MoveCard")).toBe("project.write");
    expect(projectPermissionFor("SetBoardPresets")).toBe("board.manage");
    expect(projectPermissionFor("DeleteCard")).toBe("board.manage");
  });

  test("a project RPC nobody classified needs project.write (fail closed)", () => {
    expect(projectPermissionFor("SomeNewProjectRpc")).toBe("project.write");
  });

  test("a viewer may call only the read RPCs; a member every one but board management", () => {
    for (const tag of projectTags) {
      const need = projectPermissionFor(tag);
      expect(hasPermission(expandRole("viewer"), need)).toBe(PROJECT_READ_TAGS.has(tag));
      expect(hasPermission(expandRole("member"), need)).toBe(!BOARD_MANAGE_TAGS.has(tag));
      expect(hasPermission(expandRole("admin"), need)).toBe(true);
    }
  });
});

describe("the invite's consent screen", () => {
  test("a member's invite says it runs commands, changes files and uses connected accounts, for the projects chosen", () => {
    const { allows, doesNotAllow } = consentLines(expandRole("member"), ["web", "api"]);
    expect(allows.join("\n")).toMatch(/Read cards.*shared threads in: web, api/);
    expect(allows.join("\n")).toMatch(/Run commands and change files.*web, api/);
    expect(allows.join("\n")).toMatch(/connected/);
    expect(doesNotAllow).toContain("See projects you were not given");
  });

  test("a viewer's invite says it cannot run commands or change files", () => {
    const { allows, doesNotAllow } = consentLines(expandRole("viewer"), ["web"]);
    expect(allows).toHaveLength(1);
    expect(doesNotAllow[0]).toMatch(/Run commands, change files or use connected accounts/);
  });
});
