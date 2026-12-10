import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, indentOnInput } from "@codemirror/language";
import { highlightSelectionMatches, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorSelection, type Extension, StateEffect } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { useEffect, useRef } from "react";
import { type EditorDoc, registerView, updateDocState } from "./editor-store";
import { editorTheme } from "./editor-theme";
import { languageLoaderOf } from "./languages";

/*
 * One open file's CodeMirror view. The state lives in the store (`EditorDoc.state`): the view is
 * made from it on mount and hands every new state back, so closing the side panel or switching tabs
 * keeps the text, the selection and the undo history. Find / replace is CodeMirror's own panel
 * (⌘F, ⌥⌘F), drawn with the app's tokens; ⌘S saves through `onSave`.
 */

const baseExtensions = (path: string, onSave: () => void): Extension[] => [
  // The editable region's accessible name (it is a multi-line textbox): the file it edits.
  EditorView.contentAttributes.of({ "aria-label": `Edit ${path}` }),
  lineNumbers(),
  highlightActiveLineGutter(),
  highlightSpecialChars(),
  history(),
  foldGutter(),
  drawSelection(),
  dropCursor(),
  EditorView.lineWrapping,
  indentOnInput(),
  bracketMatching(),
  rectangularSelection(),
  crosshairCursor(),
  highlightActiveLine(),
  highlightSelectionMatches(),
  search({ top: true }),
  keymap.of([
    {
      key: "Mod-s",
      preventDefault: true,
      run: () => {
        onSave();
        return true;
      },
    },
    ...defaultKeymap,
    ...searchKeymap,
    ...historyKeymap,
    ...foldKeymap,
    indentWithTab,
  ]),
  editorTheme,
];

/** Moves the cursor to a 1-based line (and column), centred. */
const goTo = (view: EditorView, line: number, column: number | null): void => {
  const doc = view.state.doc;
  const l = doc.line(Math.min(Math.max(1, line), doc.lines));
  const pos = Math.min(l.from + Math.max(0, (column ?? 1) - 1), l.to);
  view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  view.focus();
};

export function CodeView({ tabId, doc, onSave }: { tabId: string; doc: EditorDoc; onSave: () => void }) {
  const host = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const lastGoto = useRef<number | null>(null);
  const path = doc.path;

  // One view per (tab, file): made from the stored state, which it keeps up to date.
  useEffect(() => {
    const parent = host.current;
    if (parent === null || doc.state === null) return;
    const language = new Compartment();
    const view = new EditorView({
      parent,
      state: doc.state,
      dispatch: (tr, v) => {
        v.update([tr]);
        updateDocState(tabId, path, v.state);
      },
    });
    // Our extensions, set on the stored state: a reconfigure keeps the text, the selection and the
    // history field (the same field across mounts, so Undo reaches edits made before).
    view.dispatch({ effects: StateEffect.reconfigure.of([baseExtensions(path, () => saveRef.current()), language.of([])]) });
    viewRef.current = view;
    registerView(tabId, path, view);
    let live = true;
    const loader = languageLoaderOf(path);
    if (loader !== null) {
      void loader().then(
        (ext) => {
          if (live) view.dispatch({ effects: language.reconfigure(ext) });
        },
        () => undefined,
      );
    }
    return () => {
      live = false;
      registerView(tabId, path, null);
      updateDocState(tabId, path, view.state);
      view.destroy();
      viewRef.current = null;
    };
    // The view is made once per file; later state changes come from the view itself (or a reload through it).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId, path, doc.state === null]);

  // Open at a line (from chat, search, quick open).
  useEffect(() => {
    const view = viewRef.current;
    if (view === null || doc.goto === null || lastGoto.current === doc.goto.seq) return;
    lastGoto.current = doc.goto.seq;
    goTo(view, doc.goto.line, doc.goto.column);
  }, [doc.goto]);

  return <div ref={host} data-testid="editor-code" data-path={path} className="h-full min-h-0 overflow-hidden" />;
}
