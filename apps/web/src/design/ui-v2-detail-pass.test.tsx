import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test } from "vite-plus/test";
import { Button } from "../components/ui/button";
import { Dialog, DialogTitle } from "../components/ui/dialog";
import { ListItem } from "../components/ui/list-item";
import { Select, SelectTrigger, SelectValue } from "../components/ui/select";
import { DETAIL_TRIGGER, DETAIL_TRIGGER_BOX, DetailRow, pickerTitle } from "../board/card-drawer/detail-row";
import { cn } from "../lib/utils";

/*
 * UI v2 audit detail pass (Onboarding, Usage, Docs, Machines and the card
 * drawer): the shared pieces and the tokens the screens take their sizes
 * from. The screens themselves are measured with computed styles, in every theme, by their e2e specs
 * (sign-in-3-onboarding, ui-3-usage-plan-left, docs-panel, cloud-2-machines, phase-14-appearance,
 * phase-14-git-panel-2, ui-5-card-drawer, side-changes, phase-6).
 */

type Fs = { readFileSync: (path: URL, encoding: "utf8") => string };
const fs = (globalThis as unknown as { process: { getBuiltinModule: (id: "node:fs") => Fs } }).process.getBuiltinModule("node:fs");
const css = fs.readFileSync(new URL("../styles.css", import.meta.url), "utf8");

/** A token's value in px: a `px`/`rem` literal, or `calc(var(--x) ± Npx)` of one. */
function px(name: string): number {
  const m = new RegExp(`^\\s*${name}:\\s*([^;]+);`, "m").exec(css);
  if (m === null) throw new Error(`${name} is not declared in styles.css`);
  const value = m[1]!.trim();
  const literal = /^([\d.]+)(px|rem)$/.exec(value);
  if (literal !== null) return Number(literal[1]) * (literal[2] === "rem" ? 16 : 1);
  const viaVar = /^var\((--[\w-]+)\)$/.exec(value);
  if (viaVar !== null) return px(viaVar[1]!);
  const calc = /^calc\(var\((--[\w-]+)\)\s*([+-])\s*([\d.]+)px\)$/.exec(value);
  if (calc !== null) return px(calc[1]!) + (calc[2] === "+" ? 1 : -1) * Number(calc[3]);
  throw new Error(`${name}: cannot read ${value}`);
}

/** The class list of the first element with `data-slot` = slot in the markup. */
function classesOf(html: string, slot: string): string[] {
  const tag = new RegExp(`<[^>]*data-slot="${slot}"[^>]*>`).exec(html)?.[0] ?? "";
  return (/class="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);
}

describe("ui v2 detail pass: tokens", () => {
  test("the frame radius is 20 px (onboarding), next to the card's 12", () => {
    expect(px("--radius-frame")).toBe(20);
    expect(px("--radius-card")).toBe(12);
    expect(px("--radius-tile")).toBe(9);
    // Dialogs get 14 px corners from an unlayered rule, over any `rounded-*` utility: the frame
    // needs its own rule after it (e2e caught 14 on the onboarding dialog).
    const dialogs = css.indexOf('[data-slot="dialog-content"]:not(.border-0) {');
    const frame = css.search(/\[data-slot="dialog-content"\]\.rounded-frame \{\s*border-radius: var\(--radius-frame\);/);
    expect(dialogs).toBeGreaterThan(-1);
    expect(frame).toBeGreaterThan(dialogs);
  });

  test("a moment is 22/28 (onboarding Done, the drawer's test count), main's headline stays 18; reading is 14/23 (Docs)", () => {
    expect(px("--font-size-ui-moment")).toBe(22);
    expect(px("--line-height-ui-moment")).toBe(28);
    // Main's 18 px headline (Create org) is a different size: one declaration only, not overridden.
    expect(css.match(/--font-size-ui-headline:/g)).toHaveLength(1);
    expect(px("--font-size-ui-headline")).toBe(18);
    expect(px("--font-size-ui-reading")).toBe(14);
    expect(px("--line-height-ui-reading")).toBe(23);
    // Each is mapped to a `text-ui-*` utility, with its line height.
    for (const name of ["moment", "reading"]) {
      expect(css).toContain(`--text-ui-${name}: var(--font-size-ui-${name});`);
      expect(css).toContain(`--text-ui-${name}--line-height: var(--line-height-ui-${name});`);
    }
  });
});

describe("ui v2 detail pass: the type scale survives cn", () => {
  // tailwind-merge reads an unknown `text-ui-*` as a colour and drops it beside `text-text`.
  test.each(["page", "headline", "moment", "reading", "display"])("text-ui-%s beats a component's default size and keeps text-text", (size) => {
    const merged = cn("text-lg leading-none font-semibold", `text-ui-${size} font-semibold text-text`).split(" ");
    expect(merged).toEqual(expect.arrayContaining([`text-ui-${size}`, "text-text"]));
    expect(merged).not.toContain("text-lg");
  });

  test("the onboarding Done title renders with text-ui-moment, not the dialog's text-lg", () => {
    const html = renderToStaticMarkup(
      <Dialog open>
        <DialogTitle className="text-ui-moment leading-(--line-height-ui-moment) font-semibold text-text">You are set</DialogTitle>
      </Dialog>,
    );
    const title = classesOf(html, "dialog-title");
    expect(title).toEqual(expect.arrayContaining(["text-ui-moment", "text-text"]));
    expect(title).not.toContain("text-lg");
    // The dialog title's own `leading-none` would beat the size's line height (e2e measured 22, not 28).
    expect(title).toContain("leading-(--line-height-ui-moment)");
    expect(title).not.toContain("leading-none");
  });
});

describe("ui v2 detail pass: shared pieces", () => {
  test("Button `row` is 28 high at 12 px (Machines, Open thread); `compact` 30 high at 12 px", () => {
    const row = classesOf(renderToStaticMarkup(<Button size="row">Open</Button>), "button");
    expect(row).toEqual(expect.arrayContaining(["h-7", "text-ui-sm", "px-2", "rounded-md"]));
    const compact = classesOf(renderToStaticMarkup(<Button size="compact">Merge</Button>), "button");
    expect(compact).toEqual(expect.arrayContaining(["h-7.5", "text-ui-sm", "px-2.5", "rounded-md"]));
  });

  test("SelectTrigger `xs` is 30 high, padded 10, at 12 px (Usage account, Appearance fonts)", () => {
    const html = renderToStaticMarkup(
      <Select value="a">
        <SelectTrigger size="xs" aria-label="Font">
          <SelectValue />
        </SelectTrigger>
      </Select>,
    );
    expect(html).toContain('data-size="xs"');
    expect(classesOf(html, "select-trigger")).toEqual(
      expect.arrayContaining(["data-[size=xs]:h-7.5", "data-[size=xs]:px-2.5", "data-[size=xs]:text-ui-sm"]),
    );
  });

  test("ListItem names its title/meta stack, so a row can space it (Machines: 4 apart)", () => {
    const html = renderToStaticMarkup(<ListItem title="Studio" meta="Mac" />);
    expect(classesOf(html, "list-item-text")).toEqual(expect.arrayContaining(["flex", "flex-col"]));
  });

  test("a detail row is one 18 px line; its picker keeps 28 px and overhangs by 5 each way", () => {
    const html = renderToStaticMarkup(<DetailRow label="Machine">This Mac</DetailRow>);
    const row = classesOf(html, "detail-row");
    expect(row).toContain("min-h-4.5");
    expect(row).not.toContain("min-h-7");
    expect(html).not.toContain("min-h-7");
    expect(DETAIL_TRIGGER.split(" ")).toEqual(expect.arrayContaining(["h-7", "-my-1.25"]));
  });

  test("the 8 px overhang is the picker's box's, not the picker's (no 'Cla…', 'Hig', 2026-12-15)", () => {
    const trigger = DETAIL_TRIGGER.split(" ");
    const box = DETAIL_TRIGGER_BOX.split(" ");
    // With -ml-2 on a max-w-full trigger, its box was its margin box, 8 px narrower: every value cut short.
    expect(trigger).not.toContain("-ml-2");
    expect(trigger).toContain("max-w-full");
    expect(box).toContain("-ml-2");
    // A capped box would be its margin box again (Priority, Type sit in a column sized by it).
    expect(box.some((c) => c.startsWith("max-w-"))).toBe(false);
  });

  test("a picker's tooltip is its value in full, then why it is locked", () => {
    expect(pickerTitle("Claude", null)).toBe("Claude");
    expect(pickerTitle("Muhasebe", "Locked: the card's thread has started")).toBe("Muhasebe · Locked: the card's thread has started");
  });
});
