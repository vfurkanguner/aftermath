import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

/*
 * The Editor's CodeMirror theme, built only from the app's tokens (`styles.css`): every colour is a
 * `var(--…)`, so it follows each of the ten themes, light and dark, with no per-theme copy. Syntax
 * colours are the `--code-*` tokens (status `fg` tones, 4.5:1 on the surfaces in every theme).
 */

const v = (name: string): string => `var(--${name})`;
/** `@theme inline` tokens are not runtime variables: their own formulas, from the runtime ones. */
const RADIUS_SM = "calc(var(--radius) - 4px)";
const MONO = 'var(--font-code, ui-monospace, "SF Mono", Menlo, monospace)';

const editorChrome = EditorView.theme({
  "&": {
    height: "100%",
    color: v("text"),
    backgroundColor: v("bg"),
    fontSize: v("font-size-ui-base"),
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": {
    fontFamily: MONO,
    lineHeight: "22px",
  },
  ".cm-content": { caretColor: v("text"), paddingBlock: v("space-1") },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: v("text") },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    { backgroundColor: v("selection") },
  "&.cm-focused .cm-selectionBackground": { backgroundColor: v("selection") },
  ".cm-gutters": {
    backgroundColor: v("bg"),
    color: v("text-muted"),
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": { minWidth: "44px", padding: "0", opacity: "0.65" },
  ".cm-lineNumbers .cm-activeLineGutter": { opacity: "1" },
  // The fold arrows show while the pointer is over the gutter, or where something is folded.
  ".cm-foldGutter": { width: "12px" },
  ".cm-foldGutter span[title='Fold line']": { opacity: "0" },
  ".cm-gutters:hover .cm-foldGutter span[title='Fold line']": { opacity: "1" },
  ".cm-changedLines": { width: "6px" },
  ".cm-changedLines .cm-gutterElement": { display: "flex" },
  ".cm-changedLine": { width: "2px", height: "100%", backgroundColor: v("status-warning-fg") },
  ".cm-changedLine[data-change='added']": { backgroundColor: v("status-success-fg") },
  ".cm-changedLine[data-change='deleted']": { height: "3px", width: "6px", backgroundColor: v("status-danger-fg") },
  ".cm-line": { paddingLeft: "0" },
  ".cm-activeLine": { backgroundColor: v("code-active-line") },
  ".cm-activeLineGutter": { backgroundColor: v("code-active-line"), color: v("text") },
  ".cm-searchMatch": { backgroundColor: v("code-match"), outline: `1px solid ${v("status-warning-border")}` },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: v("status-running-bg") },
  ".cm-selectionMatch": { backgroundColor: v("selection") },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: v("status-info-bg"), outline: `1px solid ${v("status-info-border")}` },
  ".cm-foldPlaceholder": { backgroundColor: v("surface-2"), color: v("text-muted"), border: `1px solid ${v("border")}` },
  ".cm-tooltip": { backgroundColor: v("surface"), color: v("text"), border: `1px solid ${v("border")}` },
  // The find / replace panel: the app's own surfaces and controls.
  ".cm-panels": { backgroundColor: v("surface"), color: v("text") },
  ".cm-panels.cm-panels-top": { borderBottom: `1px solid ${v("border")}` },
  ".cm-panels.cm-panels-bottom": { borderTop: `1px solid ${v("border")}` },
  ".cm-panel.cm-search": { padding: `${v("space-2")} ${v("space-3")}`, fontSize: v("font-size-ui-sm") },
  ".cm-panel.cm-search label": { fontSize: v("font-size-ui-sm"), color: v("text-muted") },
  ".cm-textfield": {
    backgroundColor: v("bg"),
    color: v("text"),
    border: `1px solid ${v("border")}`,
    borderRadius: RADIUS_SM,
    fontSize: v("font-size-ui-sm"),
    padding: `${v("space-1")} ${v("space-2")}`,
  },
  ".cm-textfield:focus-visible": { outline: `2px solid ${v("tint")}`, outlineOffset: "0" },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: v("control"),
    color: v("text"),
    border: `1px solid ${v("border")}`,
    borderRadius: RADIUS_SM,
    fontSize: v("font-size-ui-sm"),
    padding: `${v("space-1")} ${v("space-2")}`,
  },
  ".cm-button:active": { backgroundColor: v("control-hover") },
  ".cm-panel.cm-search [name=close]": { color: v("text-muted"), fontSize: v("font-size-ui-md") },
});

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.modifier, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword], color: v("code-keyword") },
  { tag: [t.string, t.special(t.string), t.regexp, t.character, t.attributeValue], color: v("code-string") },
  { tag: [t.number, t.bool, t.null, t.atom, t.unit], color: v("code-number") },
  { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName, t.labelName], color: v("code-function") },
  { tag: [t.typeName, t.className, t.namespace, t.tagName, t.annotation], color: v("code-type") },
  { tag: [t.attributeName, t.propertyName], color: v("code-function") },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: v("code-comment"), fontStyle: "italic" },
  { tag: [t.meta, t.processingInstruction, t.documentMeta], color: v("code-meta") },
  { tag: t.heading, color: v("code-keyword"), fontWeight: "600" },
  { tag: t.strong, fontWeight: "600" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.link, color: v("link"), textDecoration: "underline" },
  { tag: t.invalid, color: v("status-danger-fg") },
]);

export const editorTheme: Extension = [editorChrome, syntaxHighlighting(highlight)];
