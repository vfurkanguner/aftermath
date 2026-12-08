import type { SelfUpdatePrefs } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, SettingRow } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

const LABEL = "Aftermath's source repo";
const HINT =
  "When this folder's checked-out branch moves past the build you run, and no card is running for 2 minutes, Aftermath rebuilds itself from it and restarts. Empty: off.";
const UPDATE_FAILED = "Could not save. Use an absolute path, or leave it empty.";

/** Self-update: the app's own source repo, and the commit the running app was built from. */
export function SelfUpdateSection({
  selfUpdate,
  buildSha,
  status,
}: {
  readonly selfUpdate: SelfUpdatePrefs;
  readonly buildSha: string | undefined;
  readonly status: string | undefined;
}) {
  const [path, setPath] = useState(selfUpdate.repoPath ?? "");
  const [error, setError] = useState<string | null>(null);
  const saved = selfUpdate.repoPath ?? "";
  const save = (): void => {
    setError(null);
    const trimmed = path.trim();
    void call((c) => c.UpdateSettings({ selfUpdate: { repoPath: trimmed === "" ? null : trimmed } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="settings-self-update" title="Self-update">
      <SettingRow
        label="Running build"
        hint="The commit this app was packaged from."
        aside={
          <span data-testid="self-update-build-sha" className="font-mono text-ui-sm text-text-muted" title={buildSha}>
            {buildSha === undefined ? "Not a packaged build" : buildSha.slice(0, 12)}
          </span>
        }
      />
      <div className="flex flex-col gap-3 px-4 py-3">
        <Field label={LABEL} hint={HINT}>
          <Input
            data-testid="self-update-repo-path"
            placeholder="/path/to/aftermath"
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
        </Field>
        <div className="flex items-center justify-end gap-2">
        {status === undefined || selfUpdate.repoPath === null ? null : (
          <span data-testid="self-update-status" className="mr-auto text-ui-sm text-text-muted">
            {status}
          </span>
        )}
        <Button data-testid="self-update-save" variant="secondary" size="sm" onClick={save} disabled={path.trim() === saved}>
            Save
          </Button>
        </div>
      </div>
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
