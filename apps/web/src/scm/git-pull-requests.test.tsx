import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DEFAULT_PR_VIEW } from "@/shell/pull-requests-view";
import { GitPullRequests } from "./git-pull-requests";

// The stored Filter and Sort read through useSyncExternalStore, which a server render cannot do.
vi.mock("@/shell/pull-requests-prefs", () => ({ usePrView: () => [DEFAULT_PR_VIEW, () => {}] }));

// The pages a row and "New pull request" open: they start threads, so they need a browser.
vi.mock("./git-pr-page", () => ({ GitPullRequestPage: () => null }));
vi.mock("./git-pr-new", () => ({ GitNewPullRequest: () => null }));

/*
 * AFT-622 (owner, 2026-12-19: "Sadece PR listesi kalsın"): the Git page's Pull requests tab is the
 * list alone. The checked-out branch's PR card under it showed a second spinner while the tab
 * loaded; it is gone. (e2e: pull-requests-one-spinner-while-loading in phase-14-git-panel-2.)
 */

const spinners = (html: string): number => html.match(/aria-label="Loading"/g)?.length ?? 0;

test("the Git page's Pull requests tab renders the list alone, nothing under it", () => {
  const page = readFileSync(new URL("./git-page.tsx", import.meta.url), "utf8");
  const tab = page.match(/<GitPullRequests\b[\s\S]*?\/>/g) ?? [];
  expect(tab).toHaveLength(1);
  expect(tab[0]).toBe("<GitPullRequests projectId={projectId} visible={visible} branch={ok.header.branch} onOpenCount={setPrCount} onPushed={pushedForPr} />");
  expect(page).not.toMatch(/PrCard|thisBranch/);
});

test("while it loads, the tab shows one spinner and no branch card", () => {
  const html = renderToStaticMarkup(
    <TooltipProvider>
      <GitPullRequests projectId="p-1" visible branch="main" onOpenCount={() => {}} onPushed={() => {}} />
    </TooltipProvider>,
  );
  expect(spinners(html)).toBe(1);
  expect(html).not.toContain('data-testid="scm-pr"');
});
