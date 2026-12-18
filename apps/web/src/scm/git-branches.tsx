import type { ScmBranch, ScmBranchDetail, ScmBranchDetails } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { GitBar, GitCell, GitLabel, GitList, GitNote, GitRow, GitRowText, GitSearch } from "./git-ui";
import { aheadBehindText, type BranchPr, prHeadOf, prsByBranch } from "./git-view";
import { agoText, errorText } from "./scm-view";

/*
 * UI v3 Git page, Branches (VSlackGitBranches): the checkout's local or remote branches
 * (`ScmBranchDetails`), the current one first and labelled; each with its tip commit (subject,
 * author, when), ahead/behind against its upstream and against the base branch, and its pull
 * request (from `ScmPrList`, open then merged). Checkout on the other local branches; Pull or Push
 * on the current one when it is behind or ahead. A filter and New branch (created and checked out,
 * as the header's branch menu does).
 */

type Side = "local" | "remote";

export function GitBranches({
  projectId,
  branches,
  visible,
  nonce,
  busy,
  onSwitch,
  onPull,
  onPush,
}: {
  readonly projectId: string;
  /** The local branches (`ScmBranches`), for New branch's "made" check. */
  readonly branches: ReadonlyArray<ScmBranch>;
  readonly visible: boolean;
  /** Bumped after an action that may move a branch (commit, pull, push, switch). */
  readonly nonce: number;
  readonly busy: boolean;
  readonly onSwitch: (branch: string, create: boolean) => void;
  readonly onPull: () => void;
  readonly onPush: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [side, setSide] = useState<Side>("local");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [details, setDetails] = useState<ScmBranchDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prs, setPrs] = useState<ReadonlyMap<string, BranchPr> | null>(null);
  const now = useNow();

  const load = useCallback(async () => {
    const r = await call((c) => c.ScmBranchDetails({ projectId }));
    if (r.ok) {
      setDetails(r.value);
      setError(null);
    } else setError(errorText(r.error));
  }, [projectId]);
  useEffect(() => {
    if (visible) void load();
  }, [visible, load, nonce, branches]);
  // The PR column through gh: read once per project while shown (a missing gh leaves it empty).
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void Promise.all([
      call((c) => c.ScmPrList({ state: "open", projectId, author: "anyone" })),
      call((c) => c.ScmPrList({ state: "merged", projectId, author: "anyone" })),
    ]).then(([open, merged]) => {
      if (!alive) return;
      setPrs(prsByBranch(open.ok ? open.value.items : [], merged.ok ? merged.value.items : []));
    });
    return () => {
      alive = false;
    };
  }, [visible, projectId]);

  const all = details?.branches ?? [];
  const local = all.filter((b) => !b.remote);
  const remote = all.filter((b) => b.remote);
  const q = filter.trim().toLowerCase();
  const shown = (side === "local" ? local : remote)
    .filter((b) => q === "" || b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q))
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
    <div data-testid="git-branches" data-side={side} className="flex min-h-0 flex-1 flex-col">
      <GitBar>
        <SegmentedControl size="sm" aria-label="Local or remote branches" value={side} onValueChange={(v) => setSide(v as Side)}>
          <SegmentedControlItem value="local" data-testid="git-branches-local" className="flex-none">
            Local · {details === null ? branches.length : local.length}
          </SegmentedControlItem>
          <SegmentedControlItem value="remote" data-testid="git-branches-remote" className="flex-none">
            Remote · {remote.length}
          </SegmentedControlItem>
        </SegmentedControl>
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
      {error !== null ? (
        <p role="alert" className="px-5 py-2 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      {details === null ? (
        error === null ? <GitNote>Reading branches…</GitNote> : null
      ) : shown.length === 0 ? (
        <GitNote>{q !== "" ? "No branch matches the filter." : side === "remote" ? "No remote branches. Fetch to read them." : "No branches yet."}</GitNote>
      ) : (
        <GitList className="min-h-0 overflow-auto">
          {shown.map((b) => (
            <BranchRow
              key={b.name}
              branch={b}
              base={details.base}
              pr={prs === null ? undefined : (prs.get(prHeadOf(b)) ?? null)}
              now={now}
              busy={busy}
              onSwitch={onSwitch}
              onPull={onPull}
              onPush={onPush}
            />
          ))}
        </GitList>
      )}
      {details?.truncated === true ? <GitNote>Only the newest branches are listed.</GitNote> : null}
    </div>
  );
}

function BranchRow({
  branch: b,
  base,
  pr,
  now,
  busy,
  onSwitch,
  onPull,
  onPush,
}: {
  readonly branch: ScmBranchDetail;
  readonly base: string | null;
  /** undefined: not read yet; null: none. */
  readonly pr: BranchPr | null | undefined;
  readonly now: number;
  readonly busy: boolean;
  readonly onSwitch: (branch: string, create: boolean) => void;
  readonly onPull: () => void;
  readonly onPush: () => void;
}) {
  const upstream = aheadBehindText(b.ahead, b.behind);
  const vsBase = aheadBehindText(b.aheadBase, b.behindBase);
  const baseName = base?.replace(/^[^/]+\//, "") ?? null;
  return (
    <GitRow data-testid="git-branch-row" data-branch={b.name} data-current={b.current || undefined} data-remote={b.remote || undefined}>
      <Icon name="branch" className="text-s3-muted" />
      <GitRowText
        title={
          <>
            <span className="truncate font-mono text-ui-base font-medium">{b.name}</span>
            {b.current ? <GitLabel className="text-text">Current</GitLabel> : null}
            {!b.remote && b.upstream === null ? <GitLabel>Not published</GitLabel> : null}
            {b.upstreamGone ? <GitLabel className="text-status-warning">Upstream gone</GitLabel> : null}
          </>
        }
        sub={
          <>
            {b.author === "" ? null : <Avatar name={b.author} size="xs" title={b.author} />}
            <span className="truncate">{b.subject}</span>
            {b.committedAt > 0 ? <span className="shrink-0">· {agoText(b.committedAt, now)}</span> : null}
          </>
        }
      />
      <GitCell className="w-20 justify-end font-mono tabular-nums" data-testid="git-branch-upstream" title={b.upstream === null ? undefined : `Against ${b.upstream}`}>
        {upstream ?? ""}
      </GitCell>
      <GitCell
        className="w-28 justify-end font-mono tabular-nums"
        data-testid="git-branch-base"
        title={base === null || vsBase === null ? undefined : `Against ${base}`}
      >
        {vsBase === null || baseName === null ? "" : `${vsBase} ${baseName}`}
      </GitCell>
      <GitCell className="w-18 justify-end" data-testid="git-branch-pr">
        {pr === undefined ? null : pr === null ? (
          <span>No PR</span>
        ) : (
          <a href={pr.url} target="_blank" rel="noreferrer" className="font-mono text-text hover:underline" data-state={pr.state}>
            {pr.state === "merged" ? "Merged" : `#${pr.number}`}
          </a>
        )}
      </GitCell>
      <GitCell className="w-24 justify-end">
        {b.remote || b.card ? null : b.current ? (
          (b.behind ?? 0) > 0 ? (
            <Button type="button" size="compact" variant="outline" data-testid="git-branch-pull" disabled={busy} onClick={onPull}>
              Pull
            </Button>
          ) : (b.ahead ?? 0) > 0 ? (
            <Button type="button" size="compact" variant="outline" data-testid="git-branch-push" disabled={busy} onClick={onPush}>
              Push
            </Button>
          ) : null
        ) : (
          <Button type="button" size="compact" variant="outline" data-testid="git-branch-checkout" disabled={busy} onClick={() => onSwitch(b.name, false)}>
            Checkout
          </Button>
        )}
      </GitCell>
    </GitRow>
  );
}
