import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { EmptyState } from "./empty-state";

/* UI 9: one EmptyState layout — illustration (or icon), title, one line, one action. */

describe("EmptyState", () => {
  test("an illustration takes the icon's place, decorative, at the size asked", () => {
    const html = renderToStaticMarkup(
      <EmptyState icon="check" illustration="noChanges" illustrationSize="sm" title="No changes" description="The tree is clean." action={<button type="button">Commit</button>} />,
    );
    expect(html).toContain('data-illustration="noChanges"');
    expect(html).toContain('data-size="sm"');
    expect(html).toContain('aria-hidden="true"');
    // The icon tile is not drawn as well.
    expect(html).not.toContain('data-slot="icon"');
    expect(html.indexOf("<svg")).toBeLessThan(html.indexOf("No changes"));
    expect(html.indexOf("No changes")).toBeLessThan(html.indexOf("The tree is clean."));
    expect(html.indexOf("The tree is clean.")).toBeLessThan(html.indexOf("Commit"));
  });

  test("without an illustration it stays the icon layout (dense panels)", () => {
    const html = renderToStaticMarkup(<EmptyState icon="check" title="No changes" />);
    expect(html).not.toContain("data-illustration");
    expect(html).toContain("<svg");
  });

  test("defaults to the md illustration", () => {
    expect(renderToStaticMarkup(<EmptyState illustration="emptyBoard" title="No cards yet" />)).toContain('data-size="md"');
  });
});
