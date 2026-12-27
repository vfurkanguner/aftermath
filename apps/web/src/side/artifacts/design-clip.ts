import type { GrantedScreen } from "@aftermath/contracts";
import { call } from "@/data/connection";
import { fromTheEnd, type Taken } from "./design-canvas";

/*
 * What was copied last on a design's canvas, for any design in this window: elements as their HTML,
 * screens by name. Its text is put on the clipboard too, so a paste knows whether it is still the
 * last thing copied anywhere.
 */

type Clip = { readonly text: string } & (
  | { readonly kind: "elements"; readonly parts: readonly { readonly selector: string; readonly html: string }[] }
  | { readonly kind: "screens"; readonly design: string; readonly ids: readonly string[]; /** They go where they are pasted. */ readonly cut: boolean }
);
let clip: Clip | null = null;
export const clipNow = (): Clip | null => clip;

const keep = (next: Clip): void => {
  clip = next;
  void navigator.clipboard?.writeText(next.text).catch(() => undefined);
};
export const clearClip = (): void => {
  clip = null;
};
export const copyScreens = (design: string, screens: readonly GrantedScreen[], cut: boolean): void => keep({ kind: "screens", design, ids: screens.map((s) => s.id), cut, text: screens.map((s) => s.name).join("\n") });

/** Copies elements as they are stored in `version`; false when one cannot be read. */
export const copyElements = async (design: string, version: number, taken: readonly Taken[]): Promise<boolean> => {
  // In the page's order, none inside another.
  const all = fromTheEnd(taken).reverse();
  const pages = new Map<string, Document>();
  for (const id of new Set(all.map((t) => t.screenId))) {
    const r = await call((c) => c.ReadDesignScreen({ id: design, version, screen: id }));
    if (!r.ok) return false;
    // Only read: no script of it runs, and nothing in it is loaded.
    pages.set(id, new DOMParser().parseFromString(r.value.html, "text/html"));
  }
  const parts = all.flatMap(({ screenId, target: { selector } }) => {
    const el = pages.get(screenId)!.querySelector(selector.startsWith("#") ? selector : `body > ${selector}`);
    return el === null ? [] : [{ selector, html: el.outerHTML }];
  });
  if (parts.length === 0 || parts.length < all.length) return false;
  keep({ kind: "elements", parts, text: parts.map((p) => p.html).join("\n") });
  return true;
};
