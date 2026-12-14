import type { Thread } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { HomeDraftTarget } from "./home-screen";

/* Home v2 (UI v2, `docs/design/ui-v2/HomeV2.dc.html`): the screen every new chat shows. */

const state = vi.hoisted(() => ({
  hasProjects: true,
  projects: [] as Array<{ project: { id: string; name: string }; threads: Thread[] }>,
  outside: new Map<string, { items: Array<{ lastModified: number }> | null }>(),
}));

vi.mock("@/data/store", () => ({
  useHasProjects: () => state.hasProjects,
  useWorkspace: () => ({ projects: state.projects }),
  useAgents: () => [],
}));
vi.mock("@/remote/remote-config", () => ({ useIsHostOwner: () => true }));
vi.mock("./global-lists", () => ({ useOutsideLists: () => state.outside }));
vi.mock("@/dock/dock-store", () => ({ addProjectAndOpen: vi.fn(), openFromTerminal: vi.fn(), openThread: vi.fn() }));
vi.mock("@/spotlight/spotlight-host", () => ({ openSpotlight: vi.fn() }));
// The real composer needs the whole app; the stub shows what it was given.
vi.mock("@/chat/composer", () => ({
  Composer: ({
    target,
    blockedHint,
    fold,
  }: {
    target: HomeDraftTarget;
    blockedHint?: string;
    fold?: { hidden: boolean; anchor?: HTMLElement | null };
  }) => (
    <div
      data-testid="composer-stub"
      data-project={target.projectId ?? "none"}
      data-worktree={String(target.worktree)}
      data-blocked={blockedHint ?? ""}
      data-fold={fold === undefined ? "none" : String(fold.hidden)}
      // Where its folded button floats: above the column (no anchor) or in the panel's corner box.
      data-fold-spot={fold === undefined ? "none" : fold.anchor === undefined ? "column" : "panel"}
    />
  ),
}));

const { HomeScreen } = await import("./home-screen");

const thread = (over: Partial<Thread>): Thread =>
  ({
    id: "t1",
    projectId: "p1",
    title: "A chat",
    agent: "claude",
    model: "opus",
    permissionMode: "default",
    status: "idle",
    accountId: "a1",
    sandbox: "on",
    createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    updatedAt: new Date(Date.now() - 300_000).toISOString(),
    parentThreadId: null,
    hidden: false,
    ...over,
  }) as Thread;

const target = (over: Partial<HomeDraftTarget> = {}): HomeDraftTarget => ({
  kind: "draft",
  projectId: "p1",
  draft: { agent: "claude", model: "opus", mode: "ask", accountId: null },
  onDraft: () => {},
  worktree: false,
  onThreadStarted: () => {},
  onThreadCreated: () => {},
  ...over,
});

const render = (testId = "draft-thread", over: Partial<HomeDraftTarget> = {}): string =>
  renderToStaticMarkup(<HomeScreen testId={testId} target={target(over)} />);

const count = (html: string, needle: string): number => html.split(needle).length - 1;

beforeEach(() => {
  state.hasProjects = true;
  state.projects = [
    {
      project: { id: "p1", name: "aftermath" },
      threads: [
        thread({ id: "t1", title: "Worktree sync", status: "awaiting-approval" }),
        thread({ id: "t2", title: "Sandbox review", status: "awaiting-approval" }),
        thread({ id: "t3", title: "Board server", status: "running" }),
        thread({ id: "t4", title: "Oldest", updatedAt: new Date(Date.now() - 86_400_000).toISOString() }),
      ],
    },
  ];
  state.outside = new Map([["p1", { items: [{ lastModified: Date.now() - 3_600_000 }] }]]);
});

describe("HomeScreen", () => {
  test("renders every part of Home v2 under the test id it is given", () => {
    const html = render("draft-thread");
    expect(html).toContain('data-testid="draft-thread"');
    expect(html).toContain('data-testid="empty-thread-illustration"');
    expect(html).toContain("home-glow");
    expect(html).toContain('data-testid="home-status"');
    expect(html).toContain("1 agent at work");
    expect(html).toContain("2 need you");
    expect(html).toContain("What should we build?");
    expect(html).toContain("Start a chat and tell an agent what to work on.");
    expect(html).toContain('data-testid="composer-stub"');
    expect(html).toContain("Pick up where you left off");
    expect(html).toContain('data-testid="home-see-all"');
    expect(html).toContain("1 session from your terminal");
  });

  test("shows at most 3 chats to pick up, the newest first", () => {
    const html = render();
    expect(count(html, 'data-testid="home-recent-card"')).toBe(3);
    expect(html).not.toContain("Oldest");
  });

  test("the composer gets the target as given: a draft chat's project and Worktree toggle", () => {
    const html = render("draft-thread", { projectId: "p9", worktree: true });
    expect(html).toContain('data-project="p9"');
    expect(html).toContain('data-worktree="true"');
    expect(html).toContain('data-blocked=""');
  });

  test("a draft tab's composer keeps its fold; Home's has none", () => {
    expect(render()).toContain('data-fold="none"');
    const html = renderToStaticMarkup(<HomeScreen testId="draft-thread" target={target()} fold={{ hidden: true, set: () => {} }} />);
    expect(html).toContain('data-fold="true"');
  });

  test("a draft tab's folded button floats at the panel's bottom right, not over the title (the composer is mid-screen)", () => {
    const html = renderToStaticMarkup(<HomeScreen testId="draft-thread" target={target()} fold={{ hidden: true, set: () => {} }} />);
    expect(html).toContain('data-fold-spot="panel"');
    // The corner box sits outside the scrolling view, after it, at the bottom right.
    expect(html).toMatch(/data-testid="draft-thread"[\s\S]*data-testid="composer-fold-anchor" class="absolute right-0 bottom-0 size-0"/);
    // Home, outside any panel, has no fold and no corner box.
    expect(render()).not.toContain("composer-fold-anchor");
  });

  test("no project: the composer is blocked and the screen offers to add one", () => {
    state.hasProjects = false;
    state.projects = [];
    state.outside = new Map();
    const html = render("empty-thread", { projectId: null });
    expect(html).toContain('data-blocked="Add a project to start"');
    expect(html).toContain('data-testid="empty-thread-action"');
    expect(html).not.toContain('data-testid="home-status"');
    expect(html).not.toContain('data-testid="home-recent"');
    expect(html).not.toContain('data-testid="home-terminal"');
  });

  test("lays out by its own width, so a narrow split panel falls back like a narrow Home", () => {
    const html = render();
    expect(html).toContain("@container/home");
    expect(html).toContain("@xl/home:grid-cols-3");
    expect(html).toContain("@max-md/home:px-4");
  });
});
