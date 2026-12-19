import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vite-plus/test";
import { DEFAULT_PR_VIEW } from "@/shell/pull-requests-view";
import { GitPullRequests } from "./git-pull-requests";
import { PrCard } from "./pr-card";

// The stored Filter and Sort read through useSyncExternalStore, which a server render cannot do.
vi.mock("@/shell/pull-requests-prefs", () => ({ usePrView: () => [DEFAULT_PR_VIEW, () => {}] }));

/*
 * AFT-622: while the Git page's Pull requests tab loads, the list shows its spinner and the
 * checked-out branch's card under it (as git-page.tsx wraps it, `empty:hidden`) shows nothing
 * until its first status read: one spinner, not two. The first render is the loading one (no
 * effect has run, so neither the list nor the card has read anything yet).
 */

const spinners = (html: string): number => html.match(/aria-label="Loading"/g)?.length ?? 0;

test("the Pull requests tab shows a single spinner while it loads", () => {
  const html = renderToStaticMarkup(
    <GitPullRequests
      projectId="p-1"
      visible
      onOpenCount={() => {}}
      thisBranch={
        <div className="shrink-0 px-6 pt-4 pb-4 empty:hidden">
          <PrCard projectId="p-1" visible nonce={0} readOnly={false} />
        </div>
      }
    />,
  );
  expect(spinners(html)).toBe(1);
});

test("the branch's card renders nothing before its first status read, so its empty:hidden wrapper hides", () => {
  expect(renderToStaticMarkup(<PrCard projectId="p-1" visible nonce={0} readOnly={false} />)).toBe("");
});
