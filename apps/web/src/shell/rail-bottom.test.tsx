import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { updateTile } from "./rail-update";

/*
 * The rail (UI v3, RailSlack.dc.html): the bottom group is Machines, Search, Skills, Plugins, the
 * bell and Settings. Scheduled moved to the sidebar and the update to the status bar, whose pill
 * shows only while a newer release is available (`updateTile`).
 */

const state = vi.hoisted(() => ({ settings: null as unknown, call: () => Promise.resolve({ ok: true }) }));

vi.mock("@/data/accounts", () => ({ useAppSettings: () => state.settings }));
const project = (id: string, name: string) => ({ project: { id, name, path: `/src/${name}` }, threads: [] });
const mockWorkspace = { projects: [project("a", "aftermath"), project("p", "posely-backend")] };
vi.mock("@/data/store", () => ({
  useWorkspace: () => mockWorkspace,
  useWorkspaceSelector: <T,>(select: (w: typeof mockWorkspace | null) => T): T => select(mockWorkspace),
}));
vi.mock("@/remote/remote-config", () => ({ isRemoteWindow: () => false, useIsHostOwner: () => true }));
vi.mock("@/settings/sign-in-section", () => ({ useSignIn: () => ({ state: { signedIn: false } }) }));
vi.mock("@/dock/dock-store", () => ({
  openPlugins: () => {},
  openSettings: () => {},
  openSkills: () => {},
  openThread: () => {},
}));
vi.mock("@/data/connection", () => ({ call: state.call }));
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

test("the rail's bottom group: Machines first, Settings last; no Scheduled and no update tile", () => {
  const ids = testIds(render());
  const bottom = ["open-machines", "open-spotlight", "rail-skills", "rail-plugins", "rail-needs-you", "open-settings"];
  expect(ids.filter((id) => bottom.includes(id))).toEqual(bottom);
  expect(ids.at(-1)).toBe("open-settings");
  for (const gone of ["open-scheduled", "scheduled-count", "rail-update", "rail-update-dot"]) expect(ids).not.toContain(gone);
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

const NOW = Date.parse("2026-12-15T12:00:00Z");

describe("updateTile", () => {
  test("no release state (a dev run, an older host) or idle: inactive, up to date", () => {
    expect(updateTile(undefined, NOW)).toMatchObject({ active: false, clickable: false, hint: "Up to date" });
    expect(updateTile({ state: "idle" }, NOW)).toMatchObject({ active: false, clickable: false, hint: "Up to date" });
  });

  test("idle after a check: the tooltip says when it checked", () => {
    expect(updateTile({ state: "idle", checkedAt: NOW - 3 * 60 * 60_000 }, NOW).hint).toBe("Up to date · checked 3h ago");
    expect(updateTile({ state: "idle", checkedAt: NOW - 5_000 }, NOW).hint).toBe("Up to date · checked just now");
  });

  test.each([
    ["available", true, true],
    ["failed", true, true],
    ["downloading", true, false],
    ["waiting", true, false],
    ["installing", true, false],
  ] as const)("%s → active %s, clickable %s", (s, active, clickable) => {
    expect(updateTile({ state: s, version: "0.2.0", checkedAt: NOW }, NOW)).toMatchObject({ active, clickable });
  });

  test("a failed install says why and offers a retry", () => {
    expect(updateTile({ state: "failed", version: "0.2.0", message: "the signature is not Aftermath's" }, NOW).hint).toBe(
      "Update to 0.2.0 failed: the signature is not Aftermath's · click to try again",
    );
  });
});
