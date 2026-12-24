import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { BoardJoinBannerView } from "../board/board-join-banner-view";
import { Button } from "../components/ui/button";
import { SectionGroup } from "../components/ui/section";
import { SegmentedControl, SegmentedControlItem } from "../components/ui/segmented-control";
import { cn } from "../lib/utils";

/*
 * UI v2 audit follow-up: the remaining screens
 * take the design's spacing, size, radius and type from tokens. The shared pieces are rendered; the
 * screens that need the app's stores to render are read from source, one row of the gap list each.
 */

type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const source = (path: string): string => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

/** The class list of the first element carrying `attr` (e.g. `data-testid="x"`). */
const classOf = (html: string, attr: string): string[] => {
  const at = html.indexOf(attr);
  expect(at, `${attr} is rendered`).toBeGreaterThanOrEqual(0);
  const start = html.lastIndexOf("<", at);
  const tag = html.slice(start, html.indexOf(">", at));
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);
};

describe("shared pieces", () => {
  test("a section group is a card face (12 px, rounded-card), as Settings, Onboarding and Machines draw it", () => {
    const html = renderToStaticMarkup(<SectionGroup data-testid="g" />);
    expect(classOf(html, 'data-testid="g"')).toContain("rounded-card");
    expect(classOf(html, 'data-testid="g"')).not.toContain("rounded-xl");
  });

  test("the small segmented control (`.seg.sm`): a 28 px track, 24 px segments, 12 px words", () => {
    const html = renderToStaticMarkup(
      <SegmentedControl size="sm" aria-label="Range" value="7d">
        <SegmentedControlItem value="7d">7d</SegmentedControlItem>
      </SegmentedControl>,
    );
    expect(classOf(html, 'role="radiogroup"')).toContain("h-7");
    const item = classOf(html, 'role="radio"');
    expect(item).toEqual(expect.arrayContaining(["h-6", "px-2", "text-ui-sm", "min-w-0"]));
    expect(item).not.toContain("h-7");
    expect(item).not.toContain("text-ui-base");
  });

  test("cn keeps the page and display type steps beside a text colour (DialogTitle's own text-lg goes)", () => {
    // DialogTitle is `cn("text-lg leading-none font-semibold", className)`: the onboarding step title,
    // with its className as onboarding.tsx passes it (UI v3: 22/28, the moment step's own line height).
    const passed = /<DialogTitle className="([^"]*)">\{copy\.title\}/.exec(source("onboarding/onboarding.tsx"))?.[1] ?? "";
    const title = cn("text-lg leading-none font-semibold", passed).split(" ");
    expect(title).toEqual(expect.arrayContaining(["text-ui-moment", "leading-(--line-height-ui-moment)", "text-text"]));
    expect(title).not.toContain("text-lg");
    expect(title).not.toContain("leading-none");
    expect(cn("text-ui-title", "text-ui-display text-text").split(" ")).toEqual(["text-ui-display", "text-text"]);
  });

  test("the compact button is the design's 30 px line button: 12 px words, 8 px corners", () => {
    const html = renderToStaticMarkup(<Button size="compact">Add</Button>);
    expect(classOf(html, 'data-slot="button"')).toEqual(expect.arrayContaining(["h-7.5", "rounded-md", "px-2.5", "text-ui-sm"]));
  });
});

describe("screens", () => {
  test("Join banner: 12 px card, 13 px title, 12 px body, 30 px buttons", () => {
    const html = renderToStaticMarkup(
      <BoardJoinBannerView
        offer={{ boardId: "b", orgId: "o", orgName: "Acme", boardName: "app", remote: "github.com/acme/app", people: 2, members: ["a@acme.test"] }}
        localCards={1}
        busy={false}
        onJoin={() => {}}
        onKeepLocal={() => {}}
      />,
    );
    expect(classOf(html, 'role="status"')).toContain("rounded-card");
    expect(classOf(html, 'data-testid="board-join-title"')).toContain("text-ui-base");
    expect(classOf(html, 'data-testid="board-join-body"')).toContain("text-ui-sm");
    for (const id of ["board-join-join", "board-join-keep-local"]) expect(classOf(html, `data-testid="${id}"`)).toContain("h-7.5");
  });

  // [file, what the design draws, the class the file must carry, the class it must no longer carry]
  const rows: [string, string, string, string][] = [
    ["board/card-drawer/drawer-header.tsx", "card and goal drawer title 20/26", "text-ui-page font-bold", "py-0.5 text-ui-title"],
    ["board/card-drawer/description-section.tsx", "description card 12 px", "rounded-card bg-surface shadow-hairline", "rounded-xl"],
    ["board/card-drawer/history-sections.tsx", "progress note 12 px", "rounded-card bg-surface shadow-hairline", "rounded-xl"],
    ["board/card-drawer/comments-section.tsx", "comment composer 12 px", "rounded-card bg-surface", "rounded-xl"],
    ["board/card-review.tsx", "verdict and findings 12 px", "rounded-card bg-surface", "rounded-xl"],
    ["board/goal-drawer.tsx", "goal cards list 12 px", "rounded-card bg-surface shadow-hairline", "rounded-xl"],
    ["board/goal-plan-section.tsx", "plan box 12 px", "rounded-card bg-surface shadow-hairline", "rounded-xl"],
    ["board/share/share-board-dialog.tsx", "where-it-lives option 12 px", "gap-3 rounded-card border", "gap-3 rounded-xl border"],
    ["shell/home-screen.tsx", "See all 6 px", "h-6 rounded-sm px-1.5", "h-6 rounded-md px-1.5"],
    ["chat/ask-card.ts", "a request 12 px, on the surface", "rounded-card border border-control-ring bg-surface p-4.5", "rounded-xl"],
    ["chat/step-row.tsx", "a step's words 14 px, its row 32 px", "min-h-8 w-full min-w-0 items-center gap-3 text-left text-ui-md", `text-${"["}14px]`],
    ["side/side-tab-strip.tsx", "side tab 28 px, 13 px", "flex h-7 items-center gap-2 rounded-md pr-6 pl-2.5 text-ui-base", "h-6 items-center gap-1"],
    ["side/changes/changes-tab.tsx", "diff file header 38 px", "flex h-9.5 shrink-0 items-center gap-2 border-y border-sidebar-line pr-2.5 pl-3.5", "flex h-9 shrink-0"],
    ["onboarding/onboarding.tsx", "step title 22/28 (UI v3)", 'DialogTitle className="text-ui-moment leading-(--line-height-ui-moment)', 'DialogTitle className="text-ui-title'],
    ["onboarding/onboarding-steps.tsx", "workspace choice 12 px, gap 12 (UI v3 .s3-opt)", "gap-3 rounded-card bg-surface px-3.5 py-3", "gap-4 rounded-xl px-4 py-3"],
    ["onboarding/sign-in-screens.tsx", "Skip for now 30 px, quiet (UI v3)", 'data-testid="sign-in-skip" variant="quiet" size="compact"', 'data-testid="sign-in-skip" variant="ghost" size="sm"'],
    ["usage/usage-panel.tsx", "range and metric `.seg.sm`", '<SegmentedControl\n      size="sm"', "\u0000"],
    ["shell/scheduled-tasks.tsx", "UI v3: the 52 px page head, no 20 px screen title", '<PageHeader icon="scheduled" title="Automations">', "screen-title"],
    ["docs/docs-panel.tsx", "UI v3: Edit 28 px (`.s3-btn`)", 'size="row"', 'size="compact"'],
    ["machines/machines-section.tsx", "Add is the quiet chip on the section header", 'data-testid="machines-add" variant="chip" size="sm"', 'data-testid="machines-add" variant="primary"'],
    ["settings/settings-dialog.tsx", "UI v3: close button 30 px (`.s3-icon`)", "inline-flex size-7.5 items-center", "inline-flex size-7 items-center"],
    ["settings/organization-section.tsx", "org tile letter: design 18 px, the nearest ui step (17, text-ui-title), not the off-scale text-lg", "text-ui-title font-semibold text-tint-foreground", "text-lg font-semibold"],
    // Compact minimal sidebar rows: 32 px height, 10 px sides.
    ["shell/sidebar-rows.tsx", "compact minimal: sidebar rows 32 px", '"flex h-8 w-full items-center gap-2.5 truncate rounded-lg px-2.5', '"flex h-10 w-full items-center'],
    ["components/ui/field.tsx", "roomier: setting rows 52 px, 16 px sides", "flex min-h-13 items-center justify-between gap-4 px-4 py-3", "min-h-12 items-center justify-between gap-3 px-3.5"],
    ["components/ui/section.tsx", "roomier: 12 px from a section's header to its group", '"flex flex-col gap-3", className)} {...props}>\n      <SectionHeader', '"flex flex-col gap-2.5"'],
    ["settings/settings-dialog.tsx", "roomier: 32 px between sections, 32 px sides", "flex flex-col gap-8 px-8 pt-7 pb-12", "gap-7 px-7.5 pt-6 pb-10"],
    ["components/ui/page.tsx", "roomier: a 56 px page head, a 32 px column inset", "flex h-14 shrink-0 items-center gap-3 border-b border-sidebar-line pr-4 pl-6", "h-13 shrink-0"],
    ["scm/git-ui.tsx", "roomier: Git rows 52 px, 24 px sides", "flex min-h-13 items-center gap-3 border-b border-sidebar-line px-6", "min-h-12 items-center gap-3"],
    ["chat/chat-area.tsx", "roomier: the thread column 24 px in from its sides", "mx-auto w-full max-w-190 gap-8 px-6", "max-w-190 gap-8 px-5"],
    ["board/board-card.tsx", "roomier: a card's 16 px inset", 'HANDLE_CLASS = "block cursor-grab rounded-card p-4 outline-none"', "rounded-card p-3 outline-none"],
  ];
  test.each(rows)("%s: %s", (file, _what, has, hasNot) => {
    const text = source(file);
    expect(text).toContain(has);
    expect(text).not.toContain(hasNot);
  });
});
