import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { search, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, keymap, placeholder } from "@codemirror/view";
import { useEffect, useRef } from "react";
import { editorTheme } from "../editor/editor-theme";

/**
 * A note reads as prose: room at the sides, and the placeholder in the muted text token. The text
 * area is the focused element, so it draws the focus ring itself (inset: the panel clips outside).
 */
const proseTheme = EditorView.theme({
  ".cm-content": { paddingInline: "var(--space-3)" },
  ".cm-content:focus-visible, .cm-content:focus": { outline: "2px solid var(--tint)", outlineOffset: "-2px" },
  ".cm-placeholder": { color: "var(--text-muted)" },
});

/** The caret blinks unless the owner asked for reduced motion (then it stays drawn). */
const CURSOR_BLINK_MS = 1200;
const prefersReducedMotion = (): boolean =>
  typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
/** Reduced motion: no blink at all (a 0 ms rate still leaves CodeMirror's animation set). */
const steadyCursor = EditorView.theme({ ".cm-cursorLayer": { animation: "none !important" } });

/*
 * A note's markdown editor: the Editor tab's CodeMirror and theme, without the code chrome (no
 * line numbers or folding: a note is prose). One view per note (the parent keys it by id); every
 * change goes to `onChange` (the tab handles ⌘S). Read-only for an archived note.
 */

export function NoteEditor({
  initial,
  label,
  readOnly,
  onChange,
}: {
  initial: string;
  label: string;
  readOnly: boolean;
  onChange: (body: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const change = useRef(onChange);
  change.current = onChange;

  useEffect(() => {
    const parent = host.current;
    if (parent === null) return;
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: initial,
        extensions: [
          EditorView.contentAttributes.of({ "aria-label": label, "data-testid": "note-body" }),
          history(),
          drawSelection({ cursorBlinkRate: prefersReducedMotion() ? 0 : CURSOR_BLINK_MS }),
          highlightActiveLine(),
          EditorView.lineWrapping,
          markdown(),
          search({ top: true }),
          placeholder("Write in Markdown…"),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          keymap.of([
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            indentWithTab,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) change.current(u.state.doc.toString());
          }),
          editorTheme,
          proseTheme,
          prefersReducedMotion() ? steadyCursor : [],
        ],
      }),
    });
    return () => view.destroy();
    // One view per note: the parent remounts this for another note; the text is the view's own after.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly]);

  return <div ref={host} data-testid="note-editor" className="h-full min-h-0 overflow-hidden" />;
}
