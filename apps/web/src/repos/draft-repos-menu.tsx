import { CheckBox } from "@/board/settings/rows";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import type { DraftRepos } from "./draft-repos";

/** A new thread's repositories, and the way on to another project (Idea-repos-choose). */
export function DraftReposMenu({ repos: { repos, toggle }, toProjects }: { readonly repos: DraftRepos; readonly toProjects: () => void }) {
  return (
    <div data-testid="draft-repos" className="flex flex-col p-1.5">
      <div role="group" aria-label="This thread can change">
        <p className="px-2.5 pt-1.5 pb-1 text-ui-sm text-text-muted">This thread can change</p>
        {repos.map((r) => (
          <label
            key={r.id}
            data-testid="draft-repo"
            title={r.own ? "The project's own folder is always in" : r.missing ? "Its folder is gone" : undefined}
            className={cn("flex h-9 items-center gap-2 rounded-lg pr-2.5 pl-1.5 text-ui-base text-text", r.own ? "cursor-default" : r.missing ? "cursor-default opacity-50" : "cursor-pointer hover:bg-s3-fill")}
          >
            <CheckBox checked={r.picked} disabled={r.own || r.missing} onChange={() => toggle(r.id)} className={r.own ? "[&>span]:opacity-100!" : undefined} />
            <span className="min-w-0 flex-1 truncate">{r.name}</span>
            {r.branch === null ? null : <span className="max-w-28 shrink-0 truncate font-mono text-ui-sm text-text-muted">{r.branch}</span>}
          </label>
        ))}
      </div>
      <div className="mx-2.5 my-1.5 h-px bg-sidebar-line" />
      <button type="button" data-testid="draft-repos-change" onClick={toProjects} className="flex h-9 items-center gap-3 rounded-lg px-2.5 text-left text-ui-base text-text outline-none hover:bg-s3-fill focus-visible:bg-s3-fill">
        <Icon name="folder" size="sm" aria-hidden className="text-text-muted" />
        <span className="flex-1">Change project</span>
        <Icon name="chevronRight" size="sm" aria-hidden className="text-text-muted" />
      </button>
    </div>
  );
}
