import type { CloneFailed } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";

const FAILED: Readonly<Record<CloneFailed["reason"], string>> = {
  invalid: "Type a repository's address, or owner/repo for GitHub.",
  exists: "A folder of that name is already in your code folder. Open that folder instead.",
  failed: "Could not clone it. Check the name, and that git can reach it with your account.",
};

/** Clone a repository: its address, or a name on GitHub, cloned into the code folder and added as a project. */
export function CloneForm({ onDone, testId, className }: { readonly onDone: (projectId: string) => void; readonly testId: string; readonly className?: string }) {
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clone = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    const cloned = await call((c) => c.CloneRepo({ repo }));
    if (!cloned.ok) {
      setBusy(false);
      setError(FAILED[(cloned.error as Partial<CloneFailed> | undefined)?.reason ?? "failed"]);
      return;
    }
    const added = await call((c) => c.AddProject({ path: cloned.value.path }));
    setBusy(false);
    if (added.ok) onDone(added.value.id);
    else setError(`Could not add ${cloned.value.path}`);
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <Input
          data-testid={`${testId}-input`}
          aria-label="Clone a repository"
          autoFocus
          className={cn("rounded-lg", className)}
          placeholder="owner/repo, or any repository's URL"
          value={repo}
          onChange={(e) => {
            setRepo(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (repo.trim() !== "" && !busy) void clone();
          }}
        />
        <Button type="button" data-testid={`${testId}-submit`} variant="primary" size="sm" className="font-semibold" disabled={busy || repo.trim() === ""} onClick={() => void clone()}>
          {busy ? "Cloning…" : "Clone"}
        </Button>
      </div>
      {error === null ? null : (
        <span role="alert" data-testid={`${testId}-error`} className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}
