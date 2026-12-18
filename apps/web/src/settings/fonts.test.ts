import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";

type Fonts = typeof import("./fonts");

const UI_KEY = "aftermath.font.ui";
const CODE_KEY = "aftermath.font.code";
const VERSION_KEY = "aftermath.font.version";

/** A fresh `fonts.ts` over a fake profile: `stored` is its localStorage. */
const boot = async (stored: Record<string, string>) => {
  const store = new Map(Object.entries(stored));
  const vars = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const listeners: ((e: { key: string | null }) => void)[] = [];
  Object.assign(globalThis, {
    window: {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
      addEventListener: (_: string, l: (e: { key: string | null }) => void) => listeners.push(l),
    },
    document: { documentElement: { style: { setProperty: (k: string, v: string) => vars.set(k, v) }, dataset } },
  });
  vi.resetModules();
  const fonts: Fonts = await import("./fonts");
  fonts.initFonts();
  return { fonts, store, vars, dataset, fire: (key: string) => listeners.forEach((l) => l({ key })) };
};

const before = { window: (globalThis as { window?: unknown }).window, document: (globalThis as { document?: unknown }).document };
afterEach(() => Object.assign(globalThis, before));

describe("fonts", () => {
  test("a new profile opens in the bundled Inter and JetBrains Mono", async () => {
    const { fonts, vars, dataset, store } = await boot({});
    expect(fonts.DEFAULT_UI).toBe("inter");
    expect(fonts.DEFAULT_CODE).toBe("jetbrains");
    expect(dataset).toEqual({ fontUi: "inter", fontCode: "jetbrains" });
    expect(vars.get("--font-ui")).toMatch(/^"Inter", -apple-system/);
    expect(vars.get("--font-code")).toMatch(/^"JetBrains Mono", ui-monospace/);
    // Nothing chosen, nothing stored but the migration mark.
    expect([...store.keys()]).toEqual([VERSION_KEY]);
  });

  test("the old defaults move to the new ones once; other choices stay", async () => {
    const old = await boot({ [UI_KEY]: "system", [CODE_KEY]: "menlo" });
    expect(old.dataset).toEqual({ fontUi: "inter", fontCode: "jetbrains" });
    expect(old.store.has(UI_KEY)).toBe(false);

    const picked = await boot({ [UI_KEY]: "avenir", [CODE_KEY]: "courier" });
    expect(picked.dataset).toEqual({ fontUi: "avenir", fontCode: "courier" });

    // System picked after the move is kept: the migration does not run again.
    const { fonts, store } = await boot({});
    fonts.setUiFont("system");
    fonts.setCodeFont("menlo");
    expect(store.get(UI_KEY)).toBe("system");
    const again = await boot(Object.fromEntries(store));
    expect(again.dataset).toEqual({ fontUi: "system", fontCode: "menlo" });
  });

  test("an unknown stored value falls back to the default", async () => {
    const { dataset } = await boot({ [UI_KEY]: "comic", [CODE_KEY]: "", [VERSION_KEY]: "2" });
    expect(dataset).toEqual({ fontUi: "inter", fontCode: "jetbrains" });
  });

  test("a choice applies at once, is saved, and follows another window", async () => {
    const { fonts, store, vars, dataset, fire } = await boot({});
    fonts.setUiFont("system");
    expect(vars.get("--font-ui")).toMatch(/^-apple-system/);
    expect(store.get(UI_KEY)).toBe("system");
    store.set(CODE_KEY, "monaco");
    fire(CODE_KEY);
    expect(dataset.fontCode).toBe("monaco");
    expect(vars.get("--font-code")).toMatch(/^Monaco,/);
  });

  test("styles.css loads the bundled faces and opens on the same stacks", async () => {
    const { fonts } = await boot({});
    const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const families = [...css.matchAll(/font-family: "([^"]+)";\s*font-style: (\w+);\s*font-weight: ([\d ]+);\s*font-display: swap;\s*src: url\("([^"]+)"\)/g)].map(
      (m) => [m[1], m[2], m[3], m[4]],
    );
    expect(families).toEqual([
      ["Inter", "normal", "100 900", "/fonts/inter/InterVariable.woff2"],
      ["Inter", "italic", "100 900", "/fonts/inter/InterVariable-Italic.woff2"],
      ["JetBrains Mono", "normal", "400", "/fonts/jetbrains-mono/JetBrainsMono-Regular.woff2"],
      ["JetBrains Mono", "normal", "500", "/fonts/jetbrains-mono/JetBrainsMono-Medium.woff2"],
      ["JetBrains Mono", "normal", "700", "/fonts/jetbrains-mono/JetBrainsMono-Bold.woff2"],
    ]);
    for (const [, , , url] of families) {
      expect(readFileSync(new URL(`../../public${url}`, import.meta.url)).subarray(0, 4).toString()).toBe("wOF2");
    }
    // Before initFonts runs, styles.css draws the same faces as the defaults.
    expect(css).toContain(`--font-ui: "Inter", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;`);
    expect(css).toContain(`--font-code: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;`);
    expect(fonts.UI_FONTS[0].id).toBe("inter");
    expect(fonts.CODE_FONTS[0].id).toBe("jetbrains");
  });
});
