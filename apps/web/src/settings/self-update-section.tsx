import type { SelfUpdatePrefs } from "@aftermath/contracts";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { ActionButton, Row, Section } from "./controls";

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
    <Section testId="settings-self-update" title="Self-update">
      <Row label="Running build" hint="The commit this app was packaged from.">
        <span data-testid="self-update-build-sha" className="font-mono text-xs text-text-muted" title={buildSha}>
          {buildSha === undefined ? "Not a packaged build" : buildSha.slice(0, 12)}
        </span>
      </Row>
      <div className="flex flex-col gap-2 px-4 py-3">
        <div className="text-[13px] text-text">{LABEL}</div>
        <div className="text-[11px] text-text-muted">{HINT}</div>
        <div className="flex items-center gap-2">
          <Input
            data-testid="self-update-repo-path"
            aria-label={LABEL}
            placeholder="/path/to/aftermath"
            autoComplete="off"
            spellCheck={false}
            value={path}
            onChange={(e) => setPath(e.target.value)}
          />
          <ActionButton testId="self-update-save" onClick={save} disabled={path.trim() === saved}>
            Save
          </ActionButton>
        </div>
        {status === undefined || selfUpdate.repoPath === null ? null : (
          <span data-testid="self-update-status" className="text-[11px] text-text-muted">
            {status}
          </span>
        )}
      </div>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {error}
        </div>
      )}
    </Section>
  );
}
