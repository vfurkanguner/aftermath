import { type ScmCommitDetail, type ScmLogRow, type ScmTarget } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { CloudIcon, GitBranchIcon, GitCommitHorizontalIcon, TagIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { StatusBadge } from "@/components/ui/status";
import { call } from "@/data/connection";
import { FileDiffBody } from "@/review/file-diff";
import { fileIconOf } from "./file-icon";
import { agoText, avatarIndex, errorText, initialOf } from "./scm-view";
import { LANE_W, LogPager, nodeX, ROW_H, refChips, segmentPaths } from "./scm-part2-view";

/*
 * Git panel part 2 §S7: the history with its graph. Pages of 100 commits (lanes laid out on the
 * server), one SVG per row in a virtual list; the next page loads as the list nears its end. A
 * click opens the commit: its message and its files' diffs against the first parent. UI 2: even
 * 32 px rows, the author's initial, the relative time and branch/tag chips.
 */

const PAGE = 100;
/** The theme's eight graph lanes (`--lane-1`…`--lane-8`, styles.css). */
const LANES = 8;
const color = (i: number) => `var(--lane-${(i % LANES) + 1})`;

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
  const now = Date.now();

  return (
    <div data-testid="scm-history" className="flex min-h-0 flex-1 flex-col">
      {error !== null ? (
        <p role="alert" className="px-3 py-2 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      {rows.length === 0 && error === null ? (
        <EmptyState icon={GitCommitHorizontalIcon} title="No commits yet" description="Commits show here once the branch has one." />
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
                className="absolute left-0 flex w-full items-center gap-2 px-3 text-left text-ui-base outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 aria-[current=true]:bg-selection"
                style={{ top: v.start, height: ROW_H }}
              >
                <svg width={width} height={ROW_H} className="shrink-0" aria-hidden>
                  {segmentPaths(row.top, row.bottom).map((p, i) => (
                    <path key={i} d={p.d} style={{ stroke: color(p.color) }} strokeWidth={1.5} fill="none" />
                  ))}
                  <circle cx={nodeX(row.lane)} cy={ROW_H / 2} r={row.parents.length > 1 ? 3 : 3.5} style={{ fill: color(row.color) }} stroke="var(--bg)" strokeWidth={1} />
                </svg>
                <Avatar name={row.author} />
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  {refChips(row.refs).map((c) => (
                    <StatusBadge key={c.name} data-testid="scm-log-ref" tone={c.head ? "running" : c.tag ? "info" : "neutral"} className="font-mono">
                      <Icon icon={c.tag ? TagIcon : c.remote ? CloudIcon : GitBranchIcon} />
                      {c.name}
                    </StatusBadge>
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
              <Avatar name={open.author} />
              <span className="min-w-0 truncate text-ui-base font-medium text-text">{open.author}</span>
              <span className="shrink-0 text-ui-sm text-text-muted">{new Date(open.at).toLocaleString()}</span>
              <span className="shrink-0 font-mono text-ui-sm text-text-muted">{open.sha.slice(0, 10)}</span>
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Close the commit" className="ml-auto" onClick={() => setOpen(null)}>
                <Icon icon={XIcon} size="sm" />
              </Button>
            </div>
            <pre className="whitespace-pre-wrap break-words font-sans text-ui-base text-text">{open.message}</pre>
          </div>
          {open.files.map((f) => (
            <div key={f.path} data-testid="scm-commit-file" data-path={f.path} className="border-b border-border">
              <div className="flex items-center gap-2 px-3 py-2 text-ui-sm">
                <Icon icon={fileIconOf(f.path)} size="sm" className="text-text-muted" />
                <span className="min-w-0 truncate font-mono text-text">
                  {f.oldPath !== undefined ? `${f.oldPath} → ` : ""}
                  {f.path}
                </span>
                {f.additions !== null ? (
                  <span className="ml-auto shrink-0 font-mono tabular-nums">
                    <span className="text-status-success">+{f.additions}</span> <span className="text-status-danger">−{f.deletions ?? 0}</span>
                  </span>
                ) : null}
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

/** An author's initial on their colour (`--avatar-1..7`). */
function Avatar({ name }: { readonly name: string }) {
  return (
    <span
      aria-hidden
      title={name}
      className="flex size-5 shrink-0 items-center justify-center rounded-full text-ui-xs font-semibold text-avatar-fg"
      style={{ backgroundColor: `var(--avatar-${avatarIndex(name)})` }}
    >
      {initialOf(name)}
    </span>
  );
}
