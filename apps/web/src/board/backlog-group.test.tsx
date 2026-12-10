import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vite-plus/test";
import { BacklogGroup, BacklogGroupRow } from "./backlog-group";

/* Follow-ups G: Archived and Follow-ups share one group shell (they had started to drift apart). */

const group = (testId: string, ids: string[], defaultOpen = false) =>
  renderToStaticMarkup(
    <BacklogGroup
      testId={testId}
      ids={ids}
      heading={`${testId} (${ids.length})`}
      icon="archive"
      defaultOpen={defaultOpen}
      row={(id) => <BacklogGroupRow key={id} testId={testId} cardId={id} title={`Card ${id}`} onOpen={() => {}} />}
    />,
  );

test("nothing while empty; closed by default with the test ids both groups' specs use", () => {
  expect(group("board-archived", [])).toBe("");
  const closed = group("board-follow-ups", ["a", "b"]);
  expect(closed).toContain('data-testid="board-follow-ups"');
  expect(closed).toContain('data-count="2"');
  expect(closed).toContain('data-open="false"');
  expect(closed).toContain('data-testid="board-follow-ups-toggle"');
  expect(closed).toContain('data-testid="board-follow-ups-title"');
  expect(closed).not.toContain("board-follow-ups-row");
});

test("open: one row per id, each opening its card, in the same shell for both groups", () => {
  const open = group("board-archived", ["a"], true);
  expect(open).toContain('data-testid="board-archived-row" data-card-id="a"');
  expect(open).toContain('data-testid="board-archived-open"');
  expect(open).toContain("Card a");
  // Same classes either way: one shell, no drift.
  const strip = (html: string) => html.replace(/board-(archived|follow-ups)/g, "G");
  expect(strip(group("board-archived", ["a"], true))).toBe(strip(group("board-follow-ups", ["a"], true)));
});
