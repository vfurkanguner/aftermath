import type { BoardCard } from "@aftermath/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";
import { CardFace } from "./board-card";
import { type BoardActions, BoardActionsContext } from "./board-context";
import { ParentCard } from "./parent-card";

/*
 * UI v2 audit: the board card and the goal
 * card take the spacing, size and type of `BoardCard.dc.html` and `ParentCard.dc.html`, in tokens.
 */

const base = {
  projectId: "p1",
  rank: "a",
  agent: "claude",
  model: "opus",
  permissionMode: "auto",
  accountId: "acc-1",
  threadId: null,
  badge: null,
  dependsOn: [],
  imageCount: 0,
  createdBy: null,
  queuePosition: null,
  failureReason: null,
  waitingFor: null,
  retryAt: null,
  liveKind: null,
  merge: null,
  baseBehind: null,
  attentionNote: null,
  testsPassed: null,
} as const;

const CARDS: Record<string, BoardCard> = {
  g1: { ...base, id: "g1", kind: "goal", column: "in_progress", title: "Ship the board", branch: null, progress: { done: 1, total: 3 } } as unknown as BoardCard,
  c1: {
    ...base,
    id: "c1",
    parentId: "g1",
    type: "bug",
    column: "in_progress",
    badge: "running",
    title: "Lane drags keep the goal filter",
    branch: "aftermath/lane-drag-filter",
  } as unknown as BoardCard,
};

vi.mock("@/data/board", () => ({
  countCardRender: () => undefined,
  resumeCard: () => undefined,
  useBoardCard: (_p: string, id: string) => CARDS[id],
  useBoardAutoRounds: () => 3,
  useBoardGitBranch: () => "main",
  useGoalChildIds: () => ["c1"],
  useBoardSelect: <T,>(_p: string, select: (shown: unknown, card: (id: string) => BoardCard | undefined) => T) =>
    select(undefined, (id) => CARDS[id]),
}));
vi.mock("./board-ui-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./board-ui-store")>()),
  useBoardFilter: () => "", useGoalFilter: () => null, useCardMatches: () => true }));
vi.mock("@/data/viewers", () => ({ useCardViewers: () => [] }));
vi.mock("@/data/accounts", () => ({ useAccounts: () => [{ id: "acc-1", name: "Claude", identity: { name: "Furkan Güner", email: "f@example.com" } }] }));

/** The class list of the element carrying `data-testid="<id>"` in `html`. */
function classesOf(html: string, testId: string): string[] {
  const tag = new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`).exec(html)?.[0];
  if (tag === undefined) throw new Error(`no ${testId} in the markup`);
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);
}

describe("board card spacing (BoardCard.dc.html)", () => {
  const html = renderToStaticMarkup(<CardFace card={CARDS.c1!} />);

  test("the title is 14/20", () => {
    expect(classesOf(html, "card-title")).toContain("text-ui-md");
  });

  test("the chips (goal, type) are 12 px with a 6 px radius", () => {
    for (const id of ["card-goal-chip", "card-type"]) {
      expect(classesOf(html, id)).toEqual(expect.arrayContaining(["h-5.5", "px-2", "rounded-sm", "text-ui-sm"]));
    }
  });

  test("the status row is 12 px with a 6 px gap", () => {
    expect(classesOf(html, "card-status-row")).toEqual(expect.arrayContaining(["gap-1.5", "text-ui-sm"]));
  });

  test("the footer sits 12 px under the status row; the branch is mono 12 px", () => {
    expect(classesOf(html, "card-footer")).toContain("mt-3");
    expect(classesOf(html, "card-ref")).toEqual(expect.arrayContaining(["font-mono", "text-ui-sm"]));
  });
});

describe("a card's key keeps the face at three parts (ui-7-board e2e)", () => {
  const html = renderToStaticMarkup(<CardFace card={{ ...CARDS.c1!, key: "AFT-12" } as BoardCard} />);

  test("the key sits in the footer, before the branch, not on a line over the title", () => {
    const footer = /<div[^>]*data-testid="card-footer"[\s\S]*$/.exec(html)?.[0] ?? "";
    expect(footer).toContain('data-testid="card-key"');
    expect(html.indexOf('data-testid="card-key"')).toBeGreaterThan(html.indexOf('data-testid="card-title"'));
    expect(footer.indexOf('data-testid="card-key"')).toBeLessThan(footer.indexOf('data-testid="card-ref"'));
    expect(classesOf(html, "card-key")).toEqual(expect.arrayContaining(["shrink-0", "font-mono", "text-ui-sm"]));
  });
});

describe("goal card spacing (ParentCard.dc.html)", () => {
  const actions: BoardActions = { projectId: "p1", requestMove: () => {}, openDrawer: () => {}, justDragged: () => false, instructionsId: "i" };
  const html = renderToStaticMarkup(
    <BoardActionsContext value={actions}>
      <ParentCard projectId="p1" goalId="g1" />
    </BoardActionsContext>,
  );

  test("the head: 10 px between its rows, 12 px above the title row", () => {
    expect(classesOf(html, "parent-card-head")).toEqual(expect.arrayContaining(["gap-2.5", "pt-2"]));
  });

  test("the goal title is 14 px semibold", () => {
    expect(classesOf(html, "parent-card-title")).toEqual(expect.arrayContaining(["text-ui-md", "font-semibold"]));
  });

  test("progress segments sit 3 px apart; a subtask row is 30 px tall", () => {
    expect(classesOf(html, "parent-card-segments")).toContain("gap-0.75");
    expect(classesOf(html, "parent-subtask")).toContain("h-7.5");
  });

  test("the foot has 10 px under it", () => {
    expect(classesOf(html, "parent-card-foot")).toContain("pb-2.5");
  });
});
