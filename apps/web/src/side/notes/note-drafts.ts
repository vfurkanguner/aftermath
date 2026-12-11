import type { Note, NoteFailureReason } from "@aftermath/contracts";
import { updateNote } from "@/data/notes";
import { type Autosave, AUTOSAVE_MS, makeAutosave, type NoteDraft } from "./autosave";

/*
 * Each edited note's autosave, by note id, for the window's life: a tab hidden or closed mid-save
 * still finishes its save, and reopening the note shows the unsaved text, not the last stored one.
 * The composer's `@` reads a note through `noteTextNow`, so a mention takes what the owner sees.
 */

const saves = new Map<string, Autosave>();
const failures = new Map<string, NoteFailureReason | "offline">();

export const autosaveOf = (id: string): Autosave => {
  let a = saves.get(id);
  if (a === undefined) {
    a = makeAutosave({
      delayMs: AUTOSAVE_MS,
      save: async (d) => {
        const r = await updateNote(id, d.title, d.body);
        if (r.ok) failures.delete(id);
        else failures.set(id, r.reason);
        return r.ok;
      },
    });
    saves.set(id, a);
  }
  return a;
};

/** Why the note's last save failed, if it did. */
export const saveFailureOf = (id: string): NoteFailureReason | "offline" | undefined => failures.get(id);

/** The note's title and body as the owner has them now (unsaved edits included). */
export const noteTextNow = (note: Note): NoteDraft => saves.get(note.id)?.pending() ?? { title: note.title, body: note.body };

/** Saves every note with unsaved edits now. */
export const flushAllNotes = async (): Promise<void> => {
  await Promise.all([...saves.values()].map((a) => a.flush()));
};
