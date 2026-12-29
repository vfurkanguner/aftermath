import { useState } from "react";
import { ConfirmDialog } from "@/board/confirm-dialog";
import { CheckBox } from "@/board/settings/rows";
import { REPO_CARD, RepoRow } from "./repo-row";
import { plural } from "./repos-store";

/* Undoing a turn that changed several repositories: in the ones the owner picks (Repos-undo). */

export interface ChangedRepo {
  readonly id: string;
  readonly name: string;
  readonly files: number;
}

/** The repositories a turn's files are in, in the thread's order; a file that names none is in the first. */
export const changedRepos = (files: ReadonlyArray<{ readonly repo?: string | undefined }>, repos: ReadonlyArray<{ readonly id: string; readonly name: string }>): ReadonlyArray<ChangedRepo> =>
  repos.map((r, i) => ({ id: r.id, name: r.name, files: files.filter((f) => (f.repo === undefined ? i === 0 : f.repo === r.id)).length })).filter((r) => r.files > 0);

export function UndoTurnDialog({ repos, onUndo, onCancel }: { readonly repos: ReadonlyArray<ChangedRepo>; readonly onUndo: (repos: ReadonlyArray<string>) => void; readonly onCancel: () => void }) {
  const [out, setOut] = useState<ReadonlySet<string>>(new Set());
  const picked = repos.filter((r) => !out.has(r.id));
  return (
    <ConfirmDialog
      open
      title="Undo this turn?"
      description="Files go back to how they were before it."
      confirmLabel={picked.length === 1 ? `Undo in ${picked[0]!.name}` : picked.length === 2 ? "Undo in both" : `Undo in ${picked.length}`}
      busy={picked.length === 0}
      testId="undo-turn"
      onConfirm={() => onUndo(picked.map((r) => r.id))}
      onCancel={onCancel}
    >
      <div className={REPO_CARD}>
        {repos.map((r) => (
          <RepoRow key={r.id} as="label" testId="undo-turn-repo" name={r.name} line={plural(r.files, "file")}>
            <CheckBox
              checked={!out.has(r.id)}
              onChange={() =>
                setOut((had) => {
                  const next = new Set(had);
                  if (!next.delete(r.id)) next.add(r.id);
                  return next;
                })
              }
            />
          </RepoRow>
        ))}
      </div>
    </ConfirmDialog>
  );
}
