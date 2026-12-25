import type { ScmBranch, ScmBranchDetail, ScmBranchDetails } from "@aftermath/contracts";
import { type ComponentProps, useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { GitBar, GitCell, GitLabel, GitList, GitNote, GitRow, GitRowText, GitSearch } from "./git-ui";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { copyText, GitRowMenu } from "./git-row-menu";
import { aheadBehindText, type BranchPr, branchOrder, branchTrack, homePath, prHeadOf, prsByBranch } from "./git-view";
import { GitWorktrees } from "./git-worktrees";
import { agoText, errorText } from "./scm-view";

/*
 * The Git page's Branches tab: the checkout's local or remote branches, and its worktrees
 * (`GitWorktrees`, the third segment). The branches:
 * (`ScmBranchDetails`), the current one first and labelled; each with its tip commit (subject,
 * author, when), ahead/behind against its upstream and against the base branch, and its pull
 * request (from `ScmPrList`, open then merged). The base branch first, then the current one. One
 * ahead/behind column (against the upstream, else the base). Pull (behind) or Push / Publish on the
 * current branch, Checkout on the others (off, with why, for a branch checked out in another
 * worktree or a card's), and a "…" menu. A filter and New branch (created and checked out, as the
 * header's branch menu does).
 */

type Side = "local" | "remote" | "worktrees";

export function GitBranches({
  projectId,
  branches,
  visible,
  nonce,
  busy,
  onSwitch,
  onPull,
  onPush,
  onHistory,
  worktrees,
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
  /** Shows the branch's commits in the Code tab. */
  readonly onHistory: (branch: string) => void;
  /** The Worktrees segment's own props. */
  readonly worktrees: Omit<ComponentProps<typeof GitWorktrees>, "projectId" | "bar">;
}) {
  const [filter, setFilter] = useState("");
  const [side, setSide] = useState<Side>("local");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [details, setDetails] = useState<ScmBranchDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [prs, setPrs] = useState<ReadonlyMap<string, BranchPr> | null>(null);
  /** Where the Worktrees segment puts its own words and buttons: this bar. */
  const [bar, setBar] = useState<HTMLElement | null>(null);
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
  const shown = (side === "remote" ? remote : local)
    .filter((b) => q === "" || b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q));
  const ordered = branchOrder(shown, details?.base ?? null);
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
        <SegmentedControl size="sm" aria-label="Which branches" value={side} onValueChange={(v) => setSide(v as Side)}>
          <SegmentedControlItem value="local" data-testid="git-branches-local" className="flex-none">
            Local · {details === null ? branches.length : local.length}
          </SegmentedControlItem>
          <SegmentedControlItem value="remote" data-testid="git-branches-remote" className="flex-none">
            Remote · {remote.length}
          </SegmentedControlItem>
          <SegmentedControlItem value="worktrees" data-testid="git-branches-worktrees" className="flex-none">
            Worktrees · {worktrees.worktrees?.length ?? 0}
          </SegmentedControlItem>
        </SegmentedControl>
        {side === "worktrees" ? null : <GitSearch value={filter} onChange={setFilter} placeholder="Filter branches" className="w-55" />}
        {side === "worktrees" ? <span ref={setBar} className="flex min-w-0 flex-1 items-center gap-2" /> : <span className="flex-1" />}
        {side === "worktrees" ? null : creating ? (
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
          <Button type="button" size="compact" variant="outline" data-testid="git-branch-add" disabled={busy} onClick={() => setCreating(true)} className="h-7 px-3 font-semibold">
            <Icon name="add" size="sm" />
            New branch
          </Button>
        )}
      </GitBar>
      {side === "worktrees" ? <GitWorktrees projectId={projectId} bar={bar} {...worktrees} /> : null}
      {side !== "worktrees" && error !== null ? (
        <p role="alert" className="px-5 py-2 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      {side === "worktrees" ? null : details === null ? (
        error === null ? <GitNote>Reading branches…</GitNote> : null
      ) : shown.length === 0 ? (
        <GitNote>{q !== "" ? "No branch matches the filter." : side === "remote" ? "No remote branches. Fetch to read them." : "No branches yet."}</GitNote>
      ) : (
        <GitList className="min-h-0 overflow-auto">
          {ordered.map((b) => (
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
              onHistory={onHistory}
            />
          ))}
        </GitList>
      )}
      {side !== "worktrees" && details?.truncated === true ? <GitNote>Only the newest branches are listed.</GitNote> : null}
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
  onHistory,
}: {
  readonly onHistory: (branch: string) => void;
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
  const track = branchTrack(b);
  const baseName = base?.replace(/^[^/]+\//, "") ?? null;
  const vsBase = aheadBehindText(b.aheadBase, b.behindBase);
  const elsewhere = !b.current && b.worktreePath !== undefined;
  const publish = !b.remote && b.upstream === null;
  const pull = b.current && (b.behind ?? 0) > 0;
  const canPush = b.current && (publish || b.upstreamGone || (b.ahead ?? 0) > 0);
  // Why Checkout cannot run here (git keeps a branch in one worktree; a card's branch is its card's).
  const noCheckout = elsewhere ? `Checked out in ${b.mainCheckout === true ? "the main checkout" : homePath(b.worktreePath ?? "")}` : b.card ? "Card branches belong to their cards" : null;
  return (
    <GitRow
      data-testid="git-branch-row"
      data-branch={b.name}
      data-current={b.current || undefined}
      data-remote={b.remote || undefined}
      className="min-h-14"
    >
      <Icon name="branch" className="text-s3-muted" />
      <GitRowText
        title={
          <>
            <span className="truncate font-mono text-ui-base font-medium">{b.name}</span>
            {b.current ? <GitLabel className="text-text">Current</GitLabel> : b.mainCheckout === true ? <GitLabel className="text-text">Main checkout</GitLabel> : elsewhere ? <GitLabel>Worktree</GitLabel> : null}
            {publish ? <GitLabel>Not published</GitLabel> : null}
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
      <GitCell
        className="w-17.5 font-mono tabular-nums"
        data-testid="git-branch-track"
        data-against={track?.against}
        aria-hidden="true"
        title={track === null ? undefined : track.against === "upstream" ? `Against ${b.upstream ?? "its upstream"}` : `Against ${base ?? "the base"}`}
      >
        {track?.text ?? ""}
      </GitCell>
      {/* Both counts for screen readers (the column above shows one). */}
      <span className="sr-only" data-testid="git-branch-upstream">
        {b.upstream === null ? "" : (aheadBehindText(b.ahead, b.behind) ?? "")}
      </span>
      <span className="sr-only" data-testid="git-branch-base">
        {baseName === null || vsBase === null ? "" : `${vsBase} ${baseName}`}
      </span>
      <GitCell className="w-20" data-testid="git-branch-pr">
        {pr === undefined ? null : pr === null ? (
          <span>No PR</span>
        ) : (
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1.25 hover:text-text hover:underline"
            data-state={pr.state}
          >
            <Icon name={pr.state === "merged" ? "merge" : "pullRequest"} size="sm" />
            <span className={pr.state === "merged" ? undefined : "font-mono"}>{pr.state === "merged" ? "Merged" : `#${pr.number}`}</span>
          </a>
        )}
      </GitCell>
      <span className="flex w-21 shrink-0 justify-end">
        {b.remote ? null : b.current ? (
          pull ? (
            <Button type="button" size="compact" variant="outline" data-testid="git-branch-pull" disabled={busy} onClick={onPull} className="h-7 px-3 font-semibold">
              Pull
            </Button>
          ) : (
            <Button
              type="button"
              size="compact"
              variant="outline"
              data-testid="git-branch-push"
              disabled={busy || !canPush}
              title={canPush ? undefined : "Nothing to push"}
              onClick={onPush}
              className="h-7 px-3 font-semibold"
            >
              {publish ? "Publish" : "Push"}
            </Button>
          )
        ) : (
          <Button
            type="button"
            size="compact"
            variant="outline"
            data-testid="git-branch-checkout"
            disabled={busy || noCheckout !== null}
            title={noCheckout ?? undefined}
            onClick={() => onSwitch(b.name, false)}
            className="h-7 px-3 font-semibold"
          >
            Checkout
          </Button>
        )}
      </span>
      <GitRowMenu label={`More for ${b.name}`} data-testid="git-branch-more">
        {!b.remote && !b.current ? (
          <DropdownMenuItem disabled={busy || noCheckout !== null} onSelect={() => onSwitch(b.name, false)}>
            <Icon name="branch" size="sm" />
            Checkout
          </DropdownMenuItem>
        ) : null}
        {b.current ? (
          <>
            <DropdownMenuItem disabled={busy || b.upstream === null} onSelect={onPull}>
              <Icon name="pull" size="sm" />
              Pull
            </DropdownMenuItem>
            <DropdownMenuItem disabled={busy || !canPush} onSelect={onPush}>
              <Icon name={publish ? "publish" : "push"} size="sm" />
              {publish ? "Publish" : "Push"}
            </DropdownMenuItem>
          </>
        ) : null}
        {pr === undefined || pr === null ? null : (
          <DropdownMenuItem onSelect={() => window.open(pr.url, "_blank", "noreferrer")}>
            <Icon name="external" size="sm" />
            Open pull request
          </DropdownMenuItem>
        )}
        <DropdownMenuItem data-testid="git-branch-history" onSelect={() => onHistory(b.name)}>
          <Icon name="history" size="sm" />
          Show its commits
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => copyText(b.name)}>
          <Icon name="copy" size="sm" />
          Copy branch name
        </DropdownMenuItem>
      </GitRowMenu>
    </GitRow>
  );
}
