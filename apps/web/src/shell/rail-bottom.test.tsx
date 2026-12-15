import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { selfUpdatePendingStatus as pendingLine } from "@aftermath/contracts";
import { idleHint, updateAvailable } from "./rail-update";

/*
 * Sidebar rail v2, design sync 2026-12-14 (docs/design/ui-v2/Sidebar.dc.html): the bottom group
 * is Machines, Search, Skills, Plugins, Scheduled, the bell, Settings, then the self-update
 * tile, whose dot shows only while the self-update loop says a new build is coming.
 */

const state = vi.hoisted(() => ({ settings: null as unknown }));

vi.mock("@/data/accounts", () => ({ useAppSettings: () => state.settings }));
const project = (id: string, name: string) => ({ project: { id, name, path: `/src/${name}` }, threads: [] });
vi.mock("@/data/store", () => ({ useWorkspace: () => ({ projects: [project("a", "aftermath"), project("p", "posely-backend")] }) }));
vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false, useIsHostOwner: () => true }));
vi.mock("@/settings/sign-in-section", () => ({ useSignIn: () => ({ state: { signedIn: false } }) }));
vi.mock("./global-lists", () => ({ useScheduledLists: () => [], useOutsideLists: () => [] }));
vi.mock("./global-list-words", () => ({ scheduledCount: () => 0, outsideCount: () => 3 }));
vi.mock("@/dock/dock-store", () => ({
  openPlugins: () => {},
  openScheduled: () => {},
  openSettings: () => {},
  openSkills: () => {},
  openThread: () => {},
}));
vi.mock("@/spotlight/spotlight-host", () => ({ openSpotlight: () => {} }));
vi.mock("@/org/create-org-dialog", () => ({ CreateOrgDialog: () => null }));
vi.mock("@/org/create-org", () => ({ createOrganization: () => ({ id: "org" }) }));
// Their hooks are useSyncExternalStore without a server snapshot: read them plainly here.
vi.mock("./workspace-store", async (importOriginal) => {
  const real = await importOriginal<typeof import("./workspace-store")>();
  return { ...real, useWorkspaceState: real.getWorkspaceState };
});

let rail: typeof import("./rail");
let tooltip: typeof import("@/components/ui/tooltip");
/** The first import transforms the shell's module graph: slow on a cold, loaded run. */
const IMPORT_TIMEOUT_MS = 60_000;
beforeAll(async () => {
  vi.stubGlobal("window", { localStorage: { getItem: () => null, setItem: () => {} } });
  rail = await import("./rail");
  tooltip = await import("@/components/ui/tooltip");
}, IMPORT_TIMEOUT_MS);
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  state.settings = null;
});

const render = (): string =>
  renderToStaticMarkup(createElement(tooltip.TooltipProvider, null, createElement(rail.Rail)));

const testIds = (html: string): string[] => [...html.matchAll(/data-testid="([^"]+)"/g)].map((m) => m[1]!);

const withSelfUpdate = (repoPath: string | null, selfUpdateStatus?: string): unknown => ({
  selfUpdate: { repoPath },
  ...(selfUpdateStatus === undefined ? {} : { selfUpdateStatus }),
});

test("the rail's bottom group: Machines first, the self-update tile under Settings", () => {
  const ids = testIds(render());
  const bottom = [
    "open-machines",
    "open-spotlight",
    "rail-skills",
    "rail-plugins",
    "open-scheduled",
    "rail-needs-you",
    "open-settings",
    "rail-self-update",
  ];
  expect(ids.filter((id) => bottom.includes(id))).toEqual(bottom);
  expect(ids.at(-1)).toBe("rail-self-update");
});

test("top to bottom: the logo, the workspace pickers and Create an organization; no project tiles, All, Add project or From terminal", () => {
  const html = render();
  const ids = testIds(html);
  const top = ids.slice(0, ids.indexOf("open-machines"));
  expect(top.filter((id) => id !== "rail-workspace-bar")).toEqual(["rail", "rail-logo", "rail-workspaces", "rail-workspace", "rail-create-organization"]);
  for (const gone of ["rail-project", "rail-project-activity", "rail-all", "rail-add-project", "open-from-terminal", "from-terminal-count"]) {
    expect(ids).not.toContain(gone);
  }
  // Two projects in the workspace, sessions from the terminal: still no tile or entry for either.
  expect(html).not.toContain("aftermath</button>");
  expect(html).not.toContain("From terminal");
});

test("no dot without an update; a dot and the update label while a new build is coming", () => {
  state.settings = withSelfUpdate("/src/aftermath", "Up to date");
  const idle = render();
  expect(idle).toContain('data-update="false"');
  expect(idle).not.toContain("rail-self-update-dot");
  expect(idle).toContain('aria-label="Self-update"');

  state.settings = withSelfUpdate("/src/aftermath", pendingLine.waitsForIdle("abc1234def"));
  const pending = render();
  expect(pending).toContain('data-update="true"');
  expect(pending).toContain('data-testid="rail-self-update-dot"');
  expect(pending).toContain('aria-label="Update Aftermath: new build on main"');
});

describe("updateAvailable", () => {
  test.each([
    [pendingLine.waitsForIdle("abc1234def"), true],
    [pendingLine.builtWaitsForIdle("abc1234def"), true],
    [pendingLine.building("abc1234def"), true],
    [pendingLine.restarting("abc1234def"), true],
    ["Up to date", false],
    ["Off", false],
    ["Cannot read HEAD of /src/aftermath", false],
    ["Build of abc1234 failed (not retried)", false],
    ["abc1234 failed before (not retried)", false],
    ["Restart into abc1234 did not happen (not retried)", false],
  ])("%s → %s", (status, dot) => {
    expect(updateAvailable("/src/aftermath", status)).toBe(dot);
  });

  test("off (no repo) or not loaded yet: no dot", () => {
    expect(updateAvailable(null, pendingLine.waitsForIdle("abc1234def"))).toBe(false);
    expect(updateAvailable(undefined, undefined)).toBe(false);
    expect(updateAvailable("/src/aftermath", undefined)).toBe(false);
  });

  test("the tooltip without an update says the loop's state", () => {
    expect(idleHint(null, undefined)).toBe("Self-update · Off");
    expect(idleHint("/src/aftermath", "Up to date")).toBe("Self-update · Up to date");
  });
});
