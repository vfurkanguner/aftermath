import { type ScmCommitDetail, type ScmLogRow, type ScmTarget } from "@aftermath/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useRef, useState } from "react";
import { call } from "@/data/connection";
import { FileDiffBody } from "@/review/file-diff";
import { errorText } from "./scm-view";
import { LANE_W, LogPager, nodeX, ROW_H, refChips, segmentPaths } from "./scm-part2-view";

/*
 * Git panel part 2 §S7: the history with its graph. Pages of 100 commits (lanes laid out on the
 * server), one SVG per row in a virtual list; the next page loads as the list nears its end. A
 * click opens the commit: its message and its files' diffs against the first parent.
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

  return (
    <div data-testid="scm-history" className="flex min-h-0 flex-1 flex-col">
      {error !== null ? <div className="px-3 py-1 text-[12px] text-danger">{error}</div> : null}
      {rows.length === 0 && error === null ? <div className="px-3 py-3 text-text-muted">No commits yet.</div> : null}
      <div ref={scroller} className={`min-h-0 overflow-auto ${open === null ? "flex-1" : "max-h-[40%]"}`}>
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
                aria-selected={open?.sha === row.sha}
                onClick={() => void show(row.sha)}
                className={`absolute left-0 flex w-full items-center gap-2 px-2 text-left text-[12px] hover:bg-surface-2 ${open?.sha === row.sha ? "bg-surface-2" : ""}`}
                style={{ top: v.start, height: ROW_H }}
              >
                <svg width={width} height={ROW_H} className="shrink-0" aria-hidden>
                  {segmentPaths(row.top, row.bottom).map((p, i) => (
                    <path key={i} d={p.d} style={{ stroke: color(p.color) }} strokeWidth={1.5} fill="none" />
                  ))}
                  <circle cx={nodeX(row.lane)} cy={ROW_H / 2} r={row.parents.length > 1 ? 3 : 3.5} style={{ fill: color(row.color) }} stroke="var(--bg)" strokeWidth={1} />
                </svg>
                <span className="flex min-w-0 flex-1 items-center gap-1">
                  {refChips(row.refs).map((c) => (
                    <span
                      key={c.name}
                      data-testid="scm-log-ref"
                      className={`shrink-0 rounded px-1 font-mono text-[10px] ${c.head ? "bg-accent text-bg" : c.tag ? "border border-border text-text-muted" : c.remote ? "bg-surface-2 text-text-muted" : "bg-surface-2 text-text"}`}
                    >
                      {c.name}
                    </span>
                  ))}
                  <span className="min-w-0 truncate">{row.subject}</span>
                </span>
                <span className="shrink-0 truncate text-[11px] text-text-muted">{row.author}</span>
                <span className="w-14 shrink-0 text-right font-mono text-[11px] text-text-muted">{row.sha.slice(0, 7)}</span>
              </button>
            );
          })}
        </div>
      </div>
      {open !== null ? (
        <div data-testid="scm-commit-detail" data-sha={open.sha} className="min-h-0 flex-1 overflow-auto border-t border-border">
          <div className="sticky top-0 z-10 flex flex-col gap-0.5 bg-bg px-3 py-1.5">
            <div className="flex items-center gap-2">
              <span className="font-mono text-[11px] text-text-muted">{open.sha.slice(0, 10)}</span>
              <span className="text-[11px] text-text-muted">
                {open.author} · {new Date(open.at).toLocaleString()}
              </span>
              <button type="button" className="ml-auto text-[11px] text-text-muted hover:text-text" onClick={() => setOpen(null)}>
                Close
              </button>
            </div>
            <pre className="whitespace-pre-wrap break-words font-sans text-[12px]">{open.message}</pre>
          </div>
          {open.files.map((f) => (
            <div key={f.path} data-testid="scm-commit-file" data-path={f.path} className="border-t border-border">
              <div className="px-3 py-1 font-mono text-[12px] text-text-muted">
                {f.oldPath !== undefined ? `${f.oldPath} → ` : ""}
                {f.path}
                {f.additions !== null ? ` · +${f.additions} −${f.deletions ?? 0}` : ""}
              </div>
              <FileDiffBody file={f} diffStyle="unified" />
            </div>
          ))}
          {open.truncated ? <div className="px-3 py-2 text-[11px] text-warn">More files changed than can be listed.</div> : null}
        </div>
      ) : null}
    </div>
  );
}
