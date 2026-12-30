import { isGeneralProject, type Workspace } from "@aftermath/contracts";
import { type KeyboardEvent, type ReactElement, type ReactNode, useRef, useState } from "react";
import { CloneForm } from "@/components/clone-form";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { addProject, useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { homePath } from "@/scm/git-view";
import { shortAgo } from "@/shell/sidebar-details";

/*
 * The project chip's panel: a search field, the projects by last use, "No project", and the two
 * ways to add one. Without any project it asks for the first one.
 */

export interface ProjectChoice {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  /** When a thread of it last moved; null without threads. */
  readonly usedAt: string | null;
}

/** The workspace's projects, the chosen one first and then by last use. */
export const projectChoices = (workspace: Workspace | null, chosen: string | null): readonly ProjectChoice[] =>
  (workspace?.projects ?? [])
    .filter(({ project }) => !isGeneralProject(project))
    .map(({ project, threads }) => ({
      id: project.id,
      name: project.name,
      path: project.path,
      usedAt: threads.reduce<string | null>((max, t) => (max === null || t.updatedAt > max ? t.updatedAt : max), null),
    }))
    .sort((a, b) => Number(b.id === chosen) - Number(a.id === chosen) || (b.usedAt ?? "").localeCompare(a.usedAt ?? "") || a.name.localeCompare(b.name));

export const matchProjects = (projects: readonly ProjectChoice[], query: string): readonly ProjectChoice[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return projects.filter((p) => words.every((w) => `${p.name} ${p.path}`.toLowerCase().includes(w)));
};

function Row({ title, line, tile, end, checked, lit = checked, testId, onPick }: { title: string; line: string; tile: ReactNode; end: string | null; checked: boolean; lit?: boolean; testId: string; onPick: () => void }) {
  return (
    <button
      type="button"
      role="option"
      aria-selected={checked}
      data-testid={testId}
      className={cn("flex h-12 w-full shrink-0 items-center gap-3 rounded-lg pr-3 pl-2.25 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill focus-visible:ring-1 focus-visible:ring-ring", lit && "bg-s3-fill")}
      onClick={onPick}
    >
      <span aria-hidden="true" className="flex size-7.5 shrink-0 items-center justify-center rounded-md bg-s3-fill text-ui-base font-semibold text-text">
        {tile}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-ui-md leading-4.5 font-medium text-text">{title}</span>
        <span title={line} className="mt-px block truncate text-ui-sm text-text-muted">
          {line}
        </span>
      </span>
      {checked ? <Icon name="check" size="sm" aria-hidden className="shrink-0 text-text" /> : end === null ? null : <span className="shrink-0 text-ui-sm text-text-muted">{end}</span>}
    </button>
  );
}

export function ProjectMenu({
  projectId,
  onChange,
  before,
  children,
}: {
  readonly projectId: string | null;
  readonly onChange: (projectId: string | null) => void;
  /** Shown first, with the way on to the projects (a project of several repositories: which ones). */
  readonly before?: ((toProjects: () => void) => ReactNode) | undefined;
  /** The chip. */
  readonly children: ReactElement;
}) {
  const [on, setOn] = useState(false);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [cloning, setCloning] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const root = useRef<HTMLDivElement>(null);
  const projects = projectChoices(useWorkspace(), projectId);
  const chosen = projects.some((p) => p.id === projectId) ? projectId : null;
  const hits = matchProjects(projects, query);
  const first = projects.length === 0;
  const pick = (id: string | null): void => {
    onChange(id);
    setOpen(false);
  };
  const openFolder = async (): Promise<void> => {
    setOpen(false);
    const id = await addProject();
    if (id !== null) onChange(id);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const rows = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-project-search], [role=option]") ?? []);
    const at = rows.indexOf(e.target as HTMLElement);
    if (at === -1) return;
    e.preventDefault();
    rows[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
  };
  const none = <Row title="No project" line="A thread without files" tile={<Icon name="chat" size="sm" className="text-text-muted" />} end={null} checked={chosen === null} lit={chosen === null && !first} testId="composer-project-none" onPick={() => pick(null)} />;
  const add = cloning ? (
    <CloneForm testId="composer-clone" className="min-w-0 flex-1" onDone={pick} />
  ) : (
    <div className="flex gap-1.5">
      <Button type="button" variant={first ? "primary" : "chip"} data-testid="composer-open-folder" className="h-9 flex-1 gap-2 rounded-lg text-ui-base font-medium" onClick={() => void openFolder()}>
        <Icon name="folderOpen" size="sm" aria-hidden />
        Open folder
      </Button>
      {/* The clone lands on the host's disk with its git: only the host can ask for it. */}
      {isRemoteWindow() ? null : (
        <Button type="button" variant="chip" data-testid="composer-clone" className="h-9 flex-1 gap-2 rounded-lg text-ui-base font-medium" onClick={() => setCloning(true)}>
          <Icon name="branch" size="sm" aria-hidden />
          Clone a repository
        </Button>
      )}
    </div>
  );
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
        setCloning(false);
        setOn(false);
        setNow(Date.now());
      }}
    >
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent ref={root} side="bottom" align="start" aria-label="Project" data-testid="project-menu" className={cn("flex max-h-(--radix-popover-content-available-height) flex-col overflow-x-hidden overflow-y-auto rounded-xl bg-surface p-0", before !== undefined && !on ? "w-67" : "w-89")} onKeyDown={onKeyDown}>
        {before !== undefined && !on ? (
          before(() => setOn(true))
        ) : first ? (
          <>
            <div className="flex flex-col gap-3 border-b border-sidebar-line px-3.5 pt-5 pb-3">
              <div>
                <p className="m-0 text-ui-md font-semibold text-text">Add your first project</p>
                <p className="m-0 mt-1 text-ui-base text-text-muted">{isRemoteWindow() ? "Pick a folder on the host." : "Pick a folder on this Mac or clone a repository."}</p>
              </div>
              {add}
            </div>
            <div role="listbox" aria-label="Projects" className="p-1.5">
              {none}
            </div>
          </>
        ) : (
          <>
            <div className="flex h-11.5 shrink-0 items-center gap-2.5 border-b border-sidebar-line px-4.5">
              <Icon name="search" size="sm" className="text-text-muted" aria-hidden="true" />
              <input
                data-project-search=""
                data-testid="project-search"
                type="text"
                value={query}
                placeholder="Search projects"
                aria-label="Search projects"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing || hits[0] === undefined) return;
                  e.preventDefault();
                  pick(hits[0].id);
                }}
                className="h-full min-w-0 flex-1 bg-transparent text-ui-md text-text outline-hidden placeholder:text-text-muted"
              />
            </div>
            <div role="listbox" aria-label="Projects" className="flex max-h-80 min-h-0 flex-col gap-0.5 overflow-y-auto p-1.5">
              {hits.map((p) => (
                <Row key={p.id} title={p.name} line={homePath(p.path)} tile={<span data-letter={p.name.slice(0, 1).toUpperCase()} className="before:content-[attr(data-letter)]" />} end={p.usedAt === null ? null : shortAgo(p.usedAt, now)} checked={p.id === chosen} testId="composer-project-option" onPick={() => pick(p.id)} />
              ))}
              {query.trim() === "" ? none : hits.length === 0 ? <p className="m-0 flex h-12 items-center px-3 text-ui-md text-text-muted">No projects match</p> : null}
            </div>
            <div className="border-t border-sidebar-line p-2">{add}</div>
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
