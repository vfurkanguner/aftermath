/*
 * `openInEditor` behind a dynamic import: chat messages and the card drawer link to the Editor
 * without pulling CodeMirror into their own chunk.
 */

export const openInEditorLater = (opts: { readonly threadId: string; readonly path: string; readonly line: number | null; readonly column?: number | null }): void => {
  void import("./open-in-editor").then(
    (m) => {
      if (!m.openInEditor(opts)) console.warn("[aftermath] open in editor: unknown chat");
    },
    () => console.warn("[aftermath] open in editor: the editor did not load"),
  );
};
