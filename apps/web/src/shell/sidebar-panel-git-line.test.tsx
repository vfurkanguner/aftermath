import type { Project, ProjectGitStatus } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";

/*
 * The sidebar panel header's git line shows the project the panel is about: it reads its status as
 * an open project (`active`), so window focus and the 30 s pace re-read it. Read as a folded one,
 * a new file shows only after the 5-minute idle poll (main was red: ui2-sidebar-git-line-…).
 */

const reads = vi.hoisted(() => [] as Array<{ projectId: string; active: boolean | undefined }>);

vi.mock("@/data/project-git", () => ({
  useProjectGit: (projectId: string, active?: boolean): ProjectGitStatus => {
    reads.push({ projectId, active });
    return { state: "branch", branch: "main", ahead: 0, behind: 0, dirty: 0 } as unknown as ProjectGitStatus;
  },
}));
// The dock's store loads every side panel (they read `document` at load); the header only opens tabs.
vi.mock("@/dock/dock-store", () => ({
  openBoard: () => {},
  openDocs: () => {},
  openPullRequests: () => {},
  openScm: () => {},
  openUsage: () => {},
}));

let panel: typeof import("./sidebar-panel");
/** The first import transforms the shell's module graph: slow on a cold, loaded run. */
const IMPORT_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  // Modules under the panel read `window` at load: a bare one will do.
  vi.stubGlobal("window", {});
  panel = await import("./sidebar-panel");
}, IMPORT_TIMEOUT_MS);
afterAll(() => {
  vi.unstubAllGlobals();
});

test("the header's git line reads its project as an open one (focus and the fast pace re-read it)", () => {
  const project = { id: "p1", name: "Aftermath", path: "/tmp/aftermath" } as unknown as Project;
  const html = renderToStaticMarkup(<panel.ProjectHeader project={project} members={[]} />);
  expect(html).toContain('data-testid="project-git"');
  expect(reads).toEqual([{ projectId: "p1", active: true }]);
});

test("the header's git line is a 24 px hit target, its layout still the 14 px line (main was red: phase-10-audit hit-target)", () => {
  const project = { id: "p1", name: "Aftermath", path: "/tmp/aftermath" } as unknown as Project;
  const html = renderToStaticMarkup(<panel.ProjectHeader project={project} members={[]} />);
  const button = /<button[^>]*data-testid="project-git"[^>]*>/.exec(html)?.[0] ?? "";
  const classes = /class="([^"]*)"/.exec(button)?.[1]?.split(/\s+/) ?? [];
  expect(classes).toEqual(expect.arrayContaining(["min-h-6", "-my-[5px]", "items-center"]));
});
