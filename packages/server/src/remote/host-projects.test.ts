import { expect, test } from "vite-plus/test";
import { projectsOfView } from "./host-projects.js";

test("a host's workspace view gives its projects; anything malformed is left out", () => {
  expect(
    projectsOfView({
      projects: [
        { project: { id: "p1", name: "Web app", path: "/x" }, threads: [] },
        { project: { id: 7, name: "bad" }, threads: [] },
        { threads: [] },
        { project: { id: "p2", name: "API" }, threads: [] },
      ],
    }),
  ).toEqual([
    { projectId: "p1", name: "Web app" },
    { projectId: "p2", name: "API" },
  ]);
  expect(projectsOfView(null)).toEqual([]);
  expect(projectsOfView({ projects: "x" })).toEqual([]);
});
