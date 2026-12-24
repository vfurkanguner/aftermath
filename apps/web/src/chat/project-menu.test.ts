import type { Workspace } from "@aftermath/contracts";
import { expect, it } from "vite-plus/test";
import { matchProjects, projectChoices } from "./project-menu";

const entry = (id: string, used: string[], kind = "project") => ({ project: { id, name: id, path: `/Users/a/code/${id}`, kind }, threads: used.map((updatedAt) => ({ updatedAt })) });
const workspace = { projects: [entry("old", ["2026-01-01"]), entry("new", ["2026-01-02", "2026-03-01"]), entry("general", [], "general"), entry("unused", [])] } as unknown as Workspace;

it("lists the chosen project first, then by last use, without the project-free workspace", () => {
  expect(projectChoices(workspace, null).map((p) => p.id)).toEqual(["new", "old", "unused"]);
  expect(projectChoices(workspace, "unused").map((p) => p.id)).toEqual(["unused", "new", "old"]);
  expect(projectChoices(workspace, null)[0]!.usedAt).toBe("2026-03-01");
  expect(projectChoices(null, null)).toEqual([]);
});
it("searches names and paths", () => {
  const all = projectChoices(workspace, null);
  expect(matchProjects(all, "code NEW").map((p) => p.id)).toEqual(["new"]);
  expect(matchProjects(all, "zzz")).toEqual([]);
});
