import { Schema } from "effect";

/*
 * An element of a page the owner points at, on a design's canvas or in the browser: what it says,
 * what it is and its path. Browser-safe.
 */

/** A target's words are cut here. */
export const DESIGN_LABEL_MAX = 60;

/** What was under the pointer, as the screen's own page told it: text to point with, nothing more. */
export const DESIGN_TARGET_KINDS = ["button", "link", "field", "heading", "image", "text", "area"] as const;
export const DesignTarget = Schema.Struct({
  /** Its words; empty when it has none. */
  label: Schema.String,
  kind: Schema.Literals(DESIGN_TARGET_KINDS),
  /** Its CSS path in the screen's page. */
  selector: Schema.String,
});
export type DesignTarget = typeof DesignTarget.Type;

const SELECTOR = /^[a-zA-Z0-9 >:()_#-]{0,400}$/;
/** A picked element's path, or empty when it is not one. */
export const cleanSelector = (selector: string): string => (SELECTOR.test(selector) ? selector : "");
/** A target as told by a page (untrusted): cut and checked. */
export const cleanTarget = (t: DesignTarget): DesignTarget => ({
  label: Array.from(t.label.replace(/\s+/g, " ").trim()).slice(0, DESIGN_LABEL_MAX).join(""),
  kind: t.kind,
  selector: cleanSelector(t.selector),
});

/** `“Pay $84” button`, or `area` when it has no words. */
export const targetText = (t: DesignTarget): string => (t.label === "" ? t.kind : `“${t.label}” ${t.kind}`);
