import { describe, expect, test } from "vite-plus/test";
import { MARK_PARTS, MARK_VIEWBOX } from "../chat/aftermath-mark-glyph";
import { THEME_STORAGE_KEY, THEMES } from "../settings/theme-list";
import { BOOTED_FLAG, LAUNCH_ID, LAUNCH_MARK_PX, LAUNCH_TEST_ID, launchFailScript, launchScreenHtml, themeBootScript } from "./launch-markup";

describe("launch screen markup: the shared mark, nothing else", () => {
  const html = launchScreenHtml();

  test("one element, the mark's every part from the shared glyph, at the launch size", () => {
    expect(html.startsWith(`<div id="${LAUNCH_ID}" data-testid="${LAUNCH_TEST_ID}" aria-hidden="true">`)).toBe(true);
    expect(html).toContain(`viewBox="${MARK_VIEWBOX}"`);
    expect(html).toContain(`width="${LAUNCH_MARK_PX}"`);
    for (const part of MARK_PARTS) expect(html).toContain(`d="${part.d}"`);
    expect(html.match(/<path /g)).toHaveLength(MARK_PARTS.length);
  });

  test("the loading mark's own classes (same keyframes), in currentColor: no colour in the markup", () => {
    expect(html).toContain('class="am-mark am-mark-animated"');
    expect(html).toContain('class="am-mark-ring"');
    expect(html).toContain('class="am-mark-sun"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(|<style|style=/i);
  });

  test("no text, no spinner", () => {
    expect(html.replace(/<[^>]*>/g, "").trim()).toBe("");
  });
});

describe("theme boot script: the saved theme on <html> before the first paint", () => {
  const run = (saved: string | null, throws = false) => {
    const dataset: Record<string, string> = {};
    const storage = {
      getItem: (key: string) => {
        if (throws) throw new Error("storage off");
        return key === THEME_STORAGE_KEY ? saved : null;
      },
    };
    new Function("localStorage", "document", themeBootScript(THEME_STORAGE_KEY, THEMES))(storage, {
      documentElement: { dataset },
    });
    return dataset;
  };

  test.each(THEMES.map((t) => [t.id, t.scheme] as const))("%s → scheme %s", (id, scheme) => {
    expect(run(id)).toEqual({ theme: id, scheme });
  });

  test("nothing saved, an unknown value or no storage: the default (nothing set)", () => {
    expect(run(null)).toEqual({});
    expect(run("toString")).toEqual({});
    expect(run("neon")).toEqual({});
    expect(run("graphite", true)).toEqual({});
  });
});

describe("launch screen error guard", () => {
  const run = (booted: boolean) => {
    const handlers: Record<string, () => void> = {};
    let removed = false;
    const win = { [BOOTED_FLAG]: booted, addEventListener: (type: string, f: () => void) => (handlers[type] = f) };
    const doc = { getElementById: (id: string) => (id === LAUNCH_ID ? { remove: () => (removed = true) } : null) };
    new Function("window", "document", launchFailScript())(win, doc);
    return { handlers, removed: () => removed, win };
  };

  test("an error before the app's entry ran takes the launch screen away", () => {
    const t = run(false);
    t.handlers.error!();
    expect(t.removed()).toBe(true);
    const r = run(false);
    r.handlers.unhandledrejection!();
    expect(r.removed()).toBe(true);
  });

  test("once the entry ran, errors leave it to the app", () => {
    const t = run(true);
    t.handlers.error!();
    expect(t.removed()).toBe(false);
  });
});
