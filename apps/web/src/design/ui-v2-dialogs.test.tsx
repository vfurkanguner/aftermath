import type { ComponentProps, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, test, vi } from "vite-plus/test";
import { ShareBoardDialog } from "../board/share/share-board-dialog";
import { Avatar } from "../components/ui/avatar";
import { Field } from "../components/ui/field";
import { CreateOrgDialog } from "../org/create-org-dialog";

/*
 * UI v2 audit follow-up "dialog radius token, Share and Create org dialogs"
 * (docs/notes/ui-v2-design-audit-2026-12-14.md §4, first bullet; ShareBoardDialog.dc.html,
 * CreateOrgDialog.dc.html). Dialogs are 18 px sheets; Share and Create org are 560 px wide with
 * 16 px titles, 34 px invite rows, 28 px people avatars and 8 px footer buttons.
 *
 * The dialog's portal draws nothing in a static render, so the dialog primitives draw their content
 * in place here. The first step of each dialog is rendered; the later steps need clicks, so their
 * rows are read from source, one row of the gap list each.
 */

vi.mock("@/components/ui/dialog", async (importOriginal) => {
  const real = await importOriginal<typeof import("../components/ui/dialog")>();
  return {
    ...real,
    Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? children : null),
    DialogContent: ({ children, className, showCloseButton: _close, ...props }: ComponentProps<"div"> & { showCloseButton?: boolean }) => (
      <div data-slot="dialog-content" className={className} {...props}>
        {children}
      </div>
    ),
    DialogTitle: ({ children, className }: ComponentProps<"h2">) => (
      <h2 data-slot="dialog-title" className={className}>
        {children}
      </h2>
    ),
    DialogDescription: ({ children, className, ...props }: ComponentProps<"p">) => (
      <p data-slot="dialog-description" className={className} {...props}>
        {children}
      </p>
    ),
  };
});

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

describe("tokens", () => {
  const css = source("styles.css");
  /** A custom property's value in px, through `calc(var(--radius) ± n px)` (--radius: 0.625rem). */
  const px = (name: string): number => {
    const value = new RegExp(`${name}:\\s*([^;]+);`).exec(css)?.[1]?.trim();
    expect(value, `${name} is defined`).toBeDefined();
    const calc = /^calc\(var\(--radius\)\s*([+-])\s*(\d+)px\)$/.exec(value!);
    if (calc !== null) return 10 + (calc[1] === "+" ? 1 : -1) * Number(calc[2]);
    return Number(/^(\d+)px$/.exec(value!)?.[1]);
  };

  test("a dialog sheet is 18 px (--radius-dialog), not --radius-xl's 14", () => {
    expect(px("--radius-dialog")).toBe(18);
    const rule = /\[data-slot="dialog-content"\]:not\(\.border-0\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toContain("border-radius: var(--radius-dialog)");
    expect(rule).not.toContain("--radius-xl");
  });

  test("dialog type sizes: 16 px titles, 18 px closing headline, 22 px tile letter", () => {
    expect(px("--font-size-ui-dialog")).toBe(16);
    expect(px("--font-size-ui-headline")).toBe(18);
    expect(px("--font-size-ui-tile")).toBe(22);
    for (const t of ["dialog", "headline", "tile"]) expect(css).toContain(`--text-ui-${t}: var(--font-size-ui-${t});`);
  });
});

describe("shared pieces", () => {
  test("a person's row avatar is 28 px with 11 px initials", () => {
    const html = renderToStaticMarkup(<Avatar name="Ada Lovelace" size="row" />);
    expect(classOf(html, 'data-slot="avatar"')).toEqual(expect.arrayContaining(["size-7", "text-ui-xs"]));
  });

  test("a small field's label is 12 px", () => {
    const html = renderToStaticMarkup(
      <Field label="Name" size="sm">
        <input />
      </Field>,
    );
    const label = classOf(html, "<label");
    expect(label).toContain("text-ui-sm");
    expect(label).not.toContain("text-ui-base");
  });
});

describe("Share", () => {
  const html = renderToStaticMarkup(<ShareBoardDialog open onOpenChange={() => {}} workspaces={[{ kind: "personal" }]} onShare={async () => ({ ok: true })} />);

  test("560 px wide, 16 px title", () => {
    const sheet = classOf(html, 'data-testid="share-board-dialog"');
    expect(sheet).toContain("sm:max-w-140");
    expect(sheet).not.toContain("sm:max-w-xl");
    expect(classOf(html, 'data-slot="dialog-title"')).toContain("text-ui-dialog");
  });

  test("footer buttons: 8 px corners, 14 px padding (Cancel) and 16 px (the action)", () => {
    expect(classOf(html, 'data-testid="share-cancel"')).toEqual(expect.arrayContaining(["rounded-md", "px-3.5"]));
    expect(classOf(html, 'data-testid="share-submit"')).toEqual(expect.arrayContaining(["rounded-md", "px-4"]));
  });

  // [what the design draws, the text the source must carry, the text it must no longer carry]
  const rows: [string, string, string][] = [
    ["invite field 34 px", "flex min-h-8.5 min-w-0 flex-1 cursor-text", "flex min-h-8 min-w-0 flex-1 cursor-text"],
    ["Invite button 34 px, 12 px, r 8", 'data-testid="share-invite-add" disabled={chips.length === 0 && draft.trim() === ""} onClick={invite} className="h-8.5 rounded-md px-3.5 text-ui-sm"', 'className="h-8 px-3.5 text-ui-sm"'],
    ["role picker 34 px, px 10, gap 6 (beats the trigger's own data-[size=sm]:h-8)", 'bare ? "h-7 border-transparent text-text-muted shadow-none" : "gap-1.5 px-2.5 data-[size=sm]:h-8.5"', ': "h-8")'],
    ["people avatars 28 px", '<Avatar name={i.email} size="row" />', '<Avatar name={i.email} size="md" />'],
  ];
  test.each(rows)("%s", (_what, carries, dropped) => {
    const file = source("board/share/share-board-dialog.tsx");
    expect(file).toContain(carries);
    expect(file).not.toContain(dropped);
  });
});

describe("Create org", () => {
  const html = renderToStaticMarkup(<CreateOrgDialog open onOpenChange={() => {}} boards={[]} onCreate={() => {}} />);

  test("560 px wide, 16 px step title", () => {
    expect(classOf(html, 'data-testid="create-org-dialog"')).toContain("sm:max-w-140");
    expect(classOf(html, 'data-slot="dialog-title"')).toContain("text-ui-dialog");
  });

  test("12 px field labels, 34 px inputs, a 22 px logo letter", () => {
    expect(classOf(html, "<label")).toContain("text-ui-sm");
    expect(classOf(html, 'data-testid="create-org-name"')).toContain("h-8.5");
    expect(classOf(html, 'data-testid="create-org-address"')).toContain("h-full");
    // The address box (the host, then the input): 34 px too.
    expect(html).toMatch(/class="[^"]*\bh-8\.5\b[^"]*"[^>]*><span class="text-text-muted">/);
    expect(classOf(html, 'data-testid="create-org-tile"')).toEqual(expect.arrayContaining(["size-14", "text-ui-tile"]));
  });

  test("footer buttons: 8 px corners, 14 px padding (Cancel) and 16 px (Continue)", () => {
    expect(classOf(html, 'data-testid="create-org-cancel"')).toEqual(expect.arrayContaining(["rounded-md", "px-3.5"]));
    expect(classOf(html, 'data-testid="create-org-next"')).toEqual(expect.arrayContaining(["rounded-md", "px-4"]));
  });

  const rows: [string, string, string][] = [
    ["done title 18 px", '<DialogTitle className="text-ui-headline font-semibold">', '<DialogTitle className="text-ui-lg font-semibold">'],
    ["done logo letter 26 px", '<OrgTile name={name} className="size-16 text-ui-display" />', '<OrgTile name={name} className="size-16 text-ui-title" />'],
    ["Add button 34 px, 12 px, r 8", 'data-testid="create-org-invite-add" disabled={draft.trim() === ""} onClick={add} className="h-8.5 rounded-md px-3.5 text-ui-sm"', 'className="h-8 px-3.5 text-ui-sm"'],
    ["invite input 34 px", 'className="h-8.5 min-w-0 flex-1 px-2.5 text-ui-base"', 'className="min-w-0 flex-1"'],
    ["people avatars 28 px", '<Avatar name={i.email} size="row" />', '<Avatar name={i.email} size="md" />'],
    ["roles box r 10", "flex flex-col gap-1.5 rounded-lg border border-border bg-bg px-3.5 py-3", "flex flex-col gap-1.5 rounded-xl border"],
    ["Connect tool rows r 12", "flex min-h-15 items-center gap-3 rounded-card border", "flex min-h-15 items-center gap-3 rounded-xl border"],
    ["Connect is the 30 px line button", 'size="compact" disabled data-testid={`create-org-connect-${tool}`} className="px-3"', 'className="h-7.5 text-ui-sm"'],
    ["board rows r 10", "flex min-h-13 w-full items-center gap-3 rounded-lg border", "flex min-h-13 w-full items-center gap-3 rounded-xl border"],
  ];
  test.each(rows)("%s", (_what, carries, dropped) => {
    const file = source("org/create-org-dialog.tsx");
    expect(file).toContain(carries);
    expect(file).not.toContain(dropped);
  });
});
