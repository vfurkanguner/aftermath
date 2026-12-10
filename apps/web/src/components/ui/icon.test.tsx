import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { cn } from "@/lib/utils";
import { GLYPHS, ICON_NAMES, Icon, isIconName } from "./icon";

/* The semantic icon vocabulary (design-system doc, "Icons"): every name draws a Phosphor glyph. */

describe("Icon", () => {
  test("every semantic name resolves to a glyph that draws", () => {
    expect(ICON_NAMES.length).toBeGreaterThan(100);
    expect(new Set(ICON_NAMES).size).toBe(ICON_NAMES.length);
    expect(Object.keys(GLYPHS).sort()).toEqual([...ICON_NAMES].sort());
    for (const name of ICON_NAMES) {
      const svg = renderToStaticMarkup(<Icon name={name} />);
      expect(svg, name).toMatch(/^<svg /);
      expect(svg, name).toMatch(/<path /);
      expect(svg, name).toContain(`data-icon="${name}"`);
    }
  });

  test("the names shared with the iPhone app are all there", () => {
    const shared = [
      "approve", "deny", "branch", "board", "terminal", "chat", "settings", "usage", "scheduled", "fromTerminal",
      "sourceControl", "merge", "review", "test", "inbox", "todo", "inProgress", "done", "warning", "danger", "info",
      "success", "running",
    ];
    for (const name of shared) expect(isIconName(name), name).toBe(true);
    expect(isIconName("GitBranch")).toBe(false);
  });

  test("sizes come from the token scale; auto leaves the size to the parent", () => {
    const md = renderToStaticMarkup(<Icon name="branch" />);
    expect(md).toContain('class="shrink-0 size-icon-md"');
    expect(md).toContain('width="16"');
    expect(renderToStaticMarkup(<Icon name="branch" size="sm" />)).toContain("size-icon-sm");
    expect(renderToStaticMarkup(<Icon name="branch" size="lg" />)).toContain("size-icon-lg");
    const auto = renderToStaticMarkup(<Icon name="branch" size="auto" />);
    expect(auto).not.toContain("size-icon");
    expect(auto).toContain('width="24"');
    // A caller's own size replaces the token (tailwind-merge knows `size-icon-*`).
    expect(renderToStaticMarkup(<Icon name="lock" className="size-3" />)).toContain('class="shrink-0 size-3"');
    expect(cn("size-icon-md", "size-2.5")).toBe("size-2.5");
  });

  test("one weight per role: regular, fill (active), duotone (empty states)", () => {
    const regular = renderToStaticMarkup(<Icon name="bookmark" />);
    const fill = renderToStaticMarkup(<Icon name="bookmark" weight="fill" />);
    const duotone = renderToStaticMarkup(<Icon name="bookmark" weight="duotone" />);
    expect(new Set([regular, fill, duotone]).size).toBe(3);
    expect(duotone).toContain('opacity="0.2"');
  });

  test("decorative by default; a label makes it an image", () => {
    expect(renderToStaticMarkup(<Icon name="warning" />)).toContain('aria-hidden="true"');
    const labelled = renderToStaticMarkup(<Icon name="warning" label="Warning" />);
    expect(labelled).toContain('role="img"');
    expect(labelled).toContain('aria-label="Warning"');
    expect(labelled).not.toContain("aria-hidden");
    // An aria-label names it too (the sidebar's "Pinned" pin), as with Lucide.
    const aria = renderToStaticMarkup(<Icon name="pin" aria-label="Pinned" />);
    expect(aria).toContain('aria-label="Pinned"');
    expect(aria).not.toContain("aria-hidden");
  });
});
