import type { ScmBranch } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { useNow } from "@/lib/use-now";
import { GitBar, GitCell, GitLabel, GitList, GitNote, GitRow, GitRowText, GitSearch } from "./git-ui";
import { agoText } from "./scm-view";

/*
 * UI v3 Git page, Branches (VSlackGitBranches): the checkout's local branches, the current one
 * first and labelled, each with its upstream and when its tip was committed; Checkout on the
 * others. A filter and New branch (created and checked out, as the header's branch menu does).
 */

export function GitBranches({
  branches,
  loaded,
  busy,
  onSwitch,
}: {
  readonly branches: ReadonlyArray<ScmBranch>;
  readonly loaded: boolean;
  readonly busy: boolean;
  readonly onSwitch: (branch: string, create: boolean) => void;
}) {
  const [filter, setFilter] = useState("");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const now = useNow();
  const q = filter.trim().toLowerCase();
  const shown = [...branches]
    .filter((b) => q === "" || b.name.toLowerCase().includes(q))
    .sort((a, b) => Number(b.current) - Number(a.current) || b.committedAt - a.committedAt);
  const trimmed = name.trim();
  const create = () => {
    if (busy || trimmed === "") return;
    onSwitch(trimmed, true);
  };
  // The field closes once the branch is there; a refusal keeps what was typed.
  const made = creating && trimmed !== "" && branches.some((b) => b.name === trimmed);
  useEffect(() => {
    if (!made) return;
    setName("");
    setCreating(false);
  }, [made]);

  return (
    <div data-testid="git-branches" className="flex min-h-0 flex-1 flex-col">
      <GitBar>
        <GitLabel className="h-7 px-2.5 text-ui-sm text-text">Local · {branches.length}</GitLabel>
        <GitSearch value={filter} onChange={setFilter} placeholder="Filter branches" className="w-55" />
        <span className="flex-1" />
        {creating ? (
          <>
            <Input
              data-testid="git-branch-new"
              aria-label="New branch name"
              placeholder="New branch name"
              value={name}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") create();
                if (e.key === "Escape") setCreating(false);
              }}
              className="h-7.5 w-55 font-mono text-ui-sm"
            />
            <Button type="button" size="compact" data-testid="git-branch-create" disabled={busy || trimmed === ""} onClick={create}>
              Create
            </Button>
            <Button type="button" size="compact" variant="quiet" onClick={() => setCreating(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button type="button" size="compact" variant="outline" data-testid="git-branch-add" disabled={busy} onClick={() => setCreating(true)}>
            <Icon name="add" size="sm" />
            New branch
          </Button>
        )}
      </GitBar>
      {!loaded ? (
        <GitNote>Reading branches…</GitNote>
      ) : shown.length === 0 ? (
        <GitNote>{q === "" ? "No branches yet." : "No branch matches the filter."}</GitNote>
      ) : (
        <GitList className="min-h-0 overflow-auto">
          {shown.map((b) => (
            <GitRow key={b.name} data-testid="git-branch-row" data-branch={b.name} data-current={b.current || undefined}>
              <Icon name="branch" className="text-s3-muted" />
              <GitRowText
                title={
                  <>
                    <span className="truncate font-mono text-ui-base font-medium">{b.name}</span>
                    {b.current ? <GitLabel className="text-text">Current</GitLabel> : null}
                  </>
                }
                sub={
                  <>
                    {b.upstream === null ? <span>Not published</span> : <span className="truncate font-mono">{b.upstream}</span>}
                    {b.committedAt > 0 ? <span className="shrink-0">· {agoText(b.committedAt, now)}</span> : null}
                  </>
                }
              />
              <GitCell className="w-24 justify-end">
                {b.current ? null : (
                  <Button type="button" size="compact" variant="outline" data-testid="git-branch-checkout" disabled={busy} onClick={() => onSwitch(b.name, false)}>
                    Checkout
                  </Button>
                )}
              </GitCell>
            </GitRow>
          ))}
        </GitList>
      )}
    </div>
  );
}
