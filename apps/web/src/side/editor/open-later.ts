/*
 * `openInEditor` behind a dynamic import: chat messages and the card drawer link to the Editor
 * without pulling CodeMirror into their own chunk.
 */

import type { OpenInEditor } from "./open-in-editor";

export const openInEditorLater = (opts: OpenInEditor): void => {
  void import("./open-in-editor").then(
    (m) => {
      if (!m.openInEditor(opts)) console.warn("[aftermath] open in editor: unknown thread");
    },
    () => console.warn("[aftermath] open in editor: the editor did not load"),
  );
};
