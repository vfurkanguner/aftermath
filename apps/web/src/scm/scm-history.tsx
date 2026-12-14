import { type ScmCommitDetail, type ScmLogRow, type ScmTarget } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { type Hue, HUES } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useNow } from "@/lib/use-now";
import { FileDiffBody } from "@/review/file-diff";
import { ChangeBadge, FileIcon } from "./git-file";
import { changeOfDiffStatus } from "./git-status";
import { agoText, errorText } from "./scm-view";
import { LANE_W, LogPager, nodeX, ROW_H, refChips, segmentPaths } from "./scm-part2-view";

/*
 * Git panel part 2 §S7: the history with its graph. Pages of 100 commits (lanes laid out on the
 * server), one SVG per row in a virtual list; the next page loads as the list nears its end. A
 * click opens the commit: its message and its files' diffs against the first parent. UI 2: even
 * 32 px rows, the author's initial, the relative time and branch/tag chips. UI 11: lanes in the
 * palette's hues, the author as the shared `Avatar`, chips tinted by kind of ref, a commit's
 * files with their type's icon and their change's badge.
 */

const PAGE = 100;
/** UI 11: a lane's colour is a hue of the UI 8 palette, in order (blue, teal, green, …), so it holds in every theme. */
const color = (i: number) => `var(--hue-${HUES[i % HUES.length]}-fg)`;
/** A ref chip's hue: the checked-out branch green, other branches violet, remote ones blue, tags amber. */
const refHue = (c: { readonly head: boolean; readonly tag: boolean; readonly remote: boolean }): Hue =>
  c.head ? "green" : c.tag ? "amber" : c.remote ? "blue" : "violet";

export function ScmHistory({ projectId, target, nonce }: { projectId: string; target: ScmTarget; nonce: number }) {
  const [rows, setRows] = useState<ReadonlyArray<ScmLogRow>>([]);
  const [hasMore, setHasMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ScmCommitDetail | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  // What the next request asks for; the pager drops answers to requests made before a reset.
  const source = useRef({ projectId, target });
  source.current = { projectId, target };
  const [pager] = useState(
    () =>
      new LogPager<ScmLogRow>(
        async (skip) => {
          const { projectId: p, target: t } = source.current;
          const r = await call((c) => c.ScmLog({ projectId: p, target: t, skip, limit: PAGE }));
          return r.ok ? { ok: true, commits: r.value.commits, hasMore: r.value.hasMore } : { ok: false, error: errorText(r.error) };
        },
        (u) => {
          if ("error" in u) {
            setError(u.error);
            return;
          }
          setError(null);
          setRows(u.rows);
          setHasMore(u.hasMore);
        },
      ),
  );

  useEffect(() => {
    setOpen(null);
    void pager.reset();
  }, [pager, projectId, target, nonce]);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_H,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();
  const last = items.at(-1)?.index ?? 0;
  useEffect(() => {
    if (hasMore && last >= rows.length - 20) void pager.more();
  }, [hasMore, last, rows.length, pager]);

  const show = async (sha: string) => {
    const r = await call((c) => c.ScmCommitDetail({ projectId, target, sha }));
    if (r.ok) setOpen(r.value);
    else setError(errorText(r.error));
  };

  const width = Math.max(1, ...rows.map((r) => r.width)) * LANE_W;
  // Ticks, so "2 min ago" stays true while the list sits idle.
  const now = useNow();

  return (
    <div data-testid="scm-history" className="flex min-h-0 flex-1 flex-col">
      {error !== null ? (
        <p role="alert" className="px-3 py-2 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      {rows.length === 0 && error === null ? (
        <EmptyState illustration="noChanges" title="No commits yet" description="Commits show here once the branch has one." />
      ) : null}
      <div ref={scroller} className={`min-h-0 overflow-auto ${open === null ? "flex-1" : "h-2/5 shrink-0"}`}>
        <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
          {items.map((v) => {
            const row = rows[v.index];
            if (row === undefined) return null;
            return (
              <button
                key={row.sha}
                type="button"
                data-testid="scm-log-row"
                data-sha={row.sha}
                data-lane={row.lane}
                aria-current={open?.sha === row.sha || undefined}
                onClick={() => void show(row.sha)}
                className="absolute left-0 flex w-full items-center gap-2 px-3 text-left text-ui-base outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-selected-row"
                style={{ top: v.start, height: ROW_H }}
              >
                <svg width={width} height={ROW_H} className="shrink-0" aria-hidden>
                  {segmentPaths(row.top, row.bottom).map((p, i) => (
                    <path key={i} d={p.d} style={{ stroke: color(p.color) }} strokeWidth={1.5} fill="none" />
                  ))}
                  <circle cx={nodeX(row.lane)} cy={ROW_H / 2} r={row.parents.length > 1 ? 3 : 3.5} style={{ fill: color(row.color) }} stroke="var(--bg)" strokeWidth={1} />
                </svg>
                <Avatar name={row.author} size="xs" title={row.author} />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {refChips(row.refs).map((c) => (
                    <Badge key={c.name} data-testid="scm-log-ref" data-head={c.head || undefined} hue={refHue(c)} className="h-5 font-mono text-ui-xs">
                      <Icon name={c.tag ? "tag" : c.remote ? "cloud" : "branch"} />
                      {c.name}
                    </Badge>
                  ))}
                  <span className="min-w-0 truncate">{row.subject}</span>
                </span>
                <time dateTime={new Date(row.at).toISOString()} title={new Date(row.at).toLocaleString()} className="shrink-0 text-ui-sm text-text-muted tabular-nums">
                  {agoText(row.at, now)}
                </time>
              </button>
            );
          })}
        </div>
      </div>
      {open !== null ? (
        <div data-testid="scm-commit-detail" data-sha={open.sha} className="min-h-0 flex-1 overflow-auto border-t border-border">
          <div className="sticky top-0 z-10 flex flex-col gap-2 border-b border-border bg-bg px-3 py-2">
            <div className="flex items-center gap-2">
              <Avatar name={open.author} size="xs" />
              <span className="min-w-0 truncate text-ui-base font-medium text-text">{open.author}</span>
              <span className="shrink-0 text-ui-sm text-text-muted">{new Date(open.at).toLocaleString()}</span>
              <span className="shrink-0 font-mono text-ui-sm text-text-muted">{open.sha.slice(0, 10)}</span>
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Close the commit" className="ml-auto" onClick={() => setOpen(null)}>
                <Icon name="close" size="sm" />
              </Button>
            </div>
            <pre className="whitespace-pre-wrap break-words font-sans text-ui-base text-text">{open.message}</pre>
          </div>
          {open.files.map((f) => (
            <div key={f.path} data-testid="scm-commit-file" data-path={f.path} className="border-b border-border">
              <div className="flex h-9 items-center gap-2 px-3 text-ui-sm">
                <FileIcon path={f.path} size="sm" />
                <span className="min-w-0 flex-1 truncate font-mono text-text">
                  {f.oldPath !== undefined ? `${f.oldPath} → ` : ""}
                  {f.path}
                </span>
                {f.additions !== null ? (
                  <span className="shrink-0 font-mono tabular-nums">
                    <span className="text-status-success">+{f.additions}</span> <span className="text-status-danger">−{f.deletions ?? 0}</span>
                  </span>
                ) : null}
                <ChangeBadge change={changeOfDiffStatus(f.status)} />
              </div>
              <FileDiffBody file={f} diffStyle="unified" />
            </div>
          ))}
          {open.truncated ? <p className="px-3 py-2 text-ui-sm text-status-warning">More files changed than can be listed.</p> : null}
        </div>
      ) : null}
    </div>
  );
}
