import type { EditorMatch } from "@aftermath/contracts";
import { useEffect, useMemo, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { fileIconOf } from "@/scm/file-icon";
import { type EditorTabState, openFile, runSearch, setSearch } from "./editor-store";

/*
 * ⌘⇧F in the Editor: ripgrep over the checkout on the server, results grouped by file; a result
 * opens its file at that line.
 */

const TOGGLE =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md font-mono text-ui-sm text-text-muted outline-none hover:bg-surface-2 hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 aria-pressed:bg-selection aria-pressed:text-text";

export function ProjectSearch({ tabId, s, focusSeq }: { tabId: string; s: EditorTabState; focusSeq: number }) {
  const input = useRef<HTMLInputElement>(null);
  const q = s.search;
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusSeq]);
  const groups = useMemo(() => {
    const out = new Map<string, EditorMatch[]>();
    for (const m of q.results ?? []) {
      let list = out.get(m.path);
      if (list === undefined) {
        list = [];
        out.set(m.path, list);
      }
      list.push(m);
    }
    return [...out];
  }, [q.results]);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="editor-search">
      <form
        className="flex shrink-0 items-center gap-1 px-2 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch(tabId);
        }}
      >
        <Input
          ref={input}
          aria-label="Search in project"
          data-testid="editor-search-input"
          placeholder="Search in project"
          value={q.query}
          className="h-7 py-0 text-ui-base"
          onChange={(e) => setSearch(tabId, (x) => ({ ...x, query: e.target.value }))}
        />
        <button
          type="button"
          className={TOGGLE}
          aria-pressed={q.caseSensitive}
          aria-label="Match case"
          title="Match case"
          onClick={() => setSearch(tabId, (x) => ({ ...x, caseSensitive: !x.caseSensitive }))}
        >
          Aa
        </button>
        <button
          type="button"
          className={TOGGLE}
          aria-pressed={q.regex}
          aria-label="Regular expression"
          title="Regular expression"
          onClick={() => setSearch(tabId, (x) => ({ ...x, regex: !x.regex }))}
        >
          .*
        </button>
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2" role="list" aria-label="Search results">
        {q.running ? (
          <div className="flex items-center gap-2 px-2 py-1 text-ui-sm text-text-muted">
            <Spinner className="size-icon-sm" />
            Searching…
          </div>
        ) : q.error !== null ? (
          <div className="px-2 py-1 text-ui-sm text-status-danger" role="alert">
            {q.error}
          </div>
        ) : q.results !== null && q.results.length === 0 ? (
          <div className="px-2 py-1 text-ui-sm text-text-muted">No results</div>
        ) : null}
        {!q.running && q.results !== null && q.results.length > 0 ? (
          <div className="px-2 py-1 text-ui-sm text-text-muted" data-testid="editor-search-count">
            {`${q.results.length}${q.truncated ? "+" : ""} results in ${groups.length} files`}
          </div>
        ) : null}
        {!q.running &&
          groups.map(([path, matches]) => (
            <div key={path} role="listitem" className="flex flex-col">
              <div className="flex h-7 items-center gap-1.5 px-2 text-ui-sm text-text">
                <Icon name={fileIconOf(path)} size="sm" className="shrink-0 text-text-muted" />
                <span className="min-w-0 truncate font-medium">{path}</span>
              </div>
              {matches.map((m) => (
                <button
                  key={`${m.line}:${m.column}`}
                  type="button"
                  data-testid="editor-search-result"
                  data-path={m.path}
                  data-line={m.line}
                  className={cn(
                    "flex min-h-7 w-full items-baseline gap-2 rounded-md py-1 pr-2 pl-8 text-left font-mono text-ui-sm text-text outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50",
                    s.active === m.path && "text-text",
                  )}
                  onClick={() => openFile(tabId, m.path, m.line, m.column)}
                >
                  <span className="shrink-0 text-text-muted tabular-nums">{m.line}</span>
                  <span className="min-w-0 truncate">{m.text.trim()}</span>
                </button>
              ))}
            </div>
          ))}
      </div>
    </div>
  );
}
