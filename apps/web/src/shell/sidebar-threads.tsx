import { isGeneralProject, type Project, type Thread } from "@aftermath/contracts";
import { type ReactNode, useMemo } from "react";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { StatusGlyph } from "@/components/run-lamp";
import { useProjectGit } from "@/data/project-git";
import { openScm } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { addLocalProject } from "./add-local-project";
import { accordionOpen, setProjectAccordion, useProjectAccordions } from "./project-accordions";
import { ProjectContextMenu } from "./project-git-line";
import { sidebarGitView } from "./project-git-words";
import { activityLamp, activityOf, activityText, agentName } from "./sidebar-details";
import { DROP_OVER, ROW_FOCUS, ThreadTree, type TriageActions, useMinuteNow, usePinDrop } from "./sidebar-rows";
import type { SidebarNode } from "./sidebar-tree";
import {
  clearFilters,
  dateGroups,
  effectiveView,
  filterNodes,
  filterText,
  GROUP_LABEL,
  type GroupBy,
  GROUPS,
  isFiltered,
  orderNodes,
  type ProjectGroup,
  projectGroups,
  setThreadsView,
  SORT_LABEL,
  type SortBy,
  SORTS,
  STATUS_LABEL,
  STATUSES,
  type StatusGroup,
  statusGroups,
  type ThreadsView,
  toggled,
  toggleGroupByProject,
  useThreadsView,
} from "./sidebar-view";

/*
 * Threads: the sidebar's one list (Threads-by-project.dc.html, Threads-view-options.dc.html). Its
 * head groups by project with one press, or opens the group, sort and filter menu; under it the
 * threads, plain or in groups. The rules are in `sidebar-view.ts`, the rows in `sidebar-rows.tsx`.
 */

/** What every tree of the list is given. */
interface TreeContext {
  readonly sortBy: SortBy;
  readonly projectNames: ReadonlyMap<string, string>;
  readonly activeThreadId: string | null | undefined;
  readonly openThreadIds: ReadonlySet<string>;
}

const HEAD_BUTTON = cn(
  "relative flex size-7 shrink-0 items-center justify-center rounded-lg text-text-muted hover:bg-s3-fill hover:text-text data-[state=open]:bg-s3-fill data-[state=open]:text-text",
  ROW_FOCUS,
);

/** A menu row that opens a list of choices to tick: Status, Project, Agent. */
function FilterSub<T extends string>({
  label,
  testId,
  options,
  chosen,
  onChange,
}: {
  label: string;
  testId: string;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  chosen: ReadonlyArray<T>;
  onChange: (next: ReadonlyArray<T>) => void;
}) {
  const text = filterText(options.filter((o) => chosen.includes(o.value)).map((o) => o.label));
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger data-testid={testId} meta={<span className={cn(chosen.length > 0 && "text-text")}>{text}</span>}>
        {label}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        {options.map((o) => (
          <DropdownMenuCheckboxItem
            key={o.value}
            data-testid={`${testId}-${o.value}`}
            checked={chosen.includes(o.value)}
            onCheckedChange={() => onChange(toggled(chosen, o.value))}
            // More than one may be ticked: the menu stays open.
            onSelect={(e) => e.preventDefault()}
          >
            {o.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** Group, sort and filter. A dot on its button says a filter hides some threads. */
function ViewMenu({ view, projects, agents }: { view: ThreadsView; projects: ReadonlyArray<Project>; agents: ReadonlyArray<Thread["agent"]> }) {
  const filtered = isFiltered(view);
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="sidebar-view"
          data-filtered={filtered ? "true" : "false"}
          title="Group, sort and filter"
          aria-label={filtered ? "Group, sort and filter threads, filters on" : "Group, sort and filter threads"}
          className={cn(HEAD_BUTTON, filtered && "text-text")}
        >
          <Icon name="viewOptions" size="sm" />
          {filtered ? <span aria-hidden="true" data-testid="sidebar-view-dot" className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-text" /> : null}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64" data-testid="sidebar-view-menu">
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="view-group" meta={GROUP_LABEL[view.groupBy]}>
            Group by
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={view.groupBy} onValueChange={(v) => setThreadsView({ groupBy: v as GroupBy })}>
              {GROUPS.map((g) => (
                <DropdownMenuRadioItem key={g} value={g} data-testid={`view-group-${g}`}>
                  {GROUP_LABEL[g]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="view-sort" meta={SORT_LABEL[view.sortBy]}>
            Sort by
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuRadioGroup value={view.sortBy} onValueChange={(v) => setThreadsView({ sortBy: v as SortBy })}>
              {SORTS.map((s) => (
                <DropdownMenuRadioItem key={s} value={s} data-testid={`view-sort-${s}`}>
                  {SORT_LABEL[s]}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <div className="flex h-8 items-center">
          <DropdownMenuLabel className="flex-1">Filter</DropdownMenuLabel>
          {filtered ? (
            <Button data-testid="view-clear" variant="secondary" size="sm" className="mr-1 h-6 px-2 text-ui-sm" onClick={clearFilters}>
              Clear all
            </Button>
          ) : null}
        </div>
        <FilterSub
          label="Status"
          testId="view-status"
          options={STATUSES.map((s) => ({ value: s, label: STATUS_LABEL[s] }))}
          chosen={view.statuses}
          onChange={(statuses) => setThreadsView({ statuses })}
        />
        {projects.length > 1 || view.projectIds.length > 0 ? (
          <FilterSub
            label="Project"
            testId="view-project"
            options={projects.map((p) => ({ value: p.id, label: isGeneralProject(p) ? "Daily threads" : p.name }))}
            chosen={view.projectIds}
            onChange={(projectIds) => setThreadsView({ projectIds })}
          />
        ) : null}
        {agents.length > 1 || view.agents.length > 0 ? (
          <FilterSub
            label="Agent"
            testId="view-agent"
            options={[...new Set([...agents, ...view.agents])].map((a) => ({ value: a, label: agentName(a) }))}
            chosen={view.agents}
            onChange={(next) => setThreadsView({ agents: next })}
          />
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          data-testid="view-archived"
          checked={view.archived}
          onCheckedChange={(archived) => setThreadsView({ archived })}
          onSelect={(e) => e.preventDefault()}
          // The switch says on or off, so the row's own tick is left out.
          className="[&>[data-slot=menu-row-check]]:hidden"
          meta={<Switch checked={view.archived} tabIndex={-1} aria-hidden="true" className="pointer-events-none" />}
        >
          Show archived
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A folding row's caret in the rows' left column: down while open, right while folded. */
function LeftCaret({ open }: { open: boolean }) {
  return (
    <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center text-s3-muted">
      <Icon name="chevronDown" size="auto" className={cn("size-3 transition-transform duration-(--motion-fast) ease-(--motion-easing)", !open && "-rotate-90")} />
    </span>
  );
}

/**
 * A project's branch, what it is ahead or behind, and a dot while its checkout has uncommitted
 * changes. It is the way to the project's Source Control. A 24 px target around the mono line.
 */
function GroupGit({ project, open }: { project: Project; open: boolean }) {
  const view = sidebarGitView(useProjectGit(project.id, open));
  if (view === null) return null;
  return (
    <button
      type="button"
      data-testid="project-git"
      data-project-id={project.id}
      data-dirty={view.dirty > 0 ? "true" : "false"}
      aria-label={`Source Control for ${project.name}: ${view.label}`}
      title={`${view.label} · Source Control`}
      onClick={() => openScm(project.id)}
      className={cn("mr-1.5 flex h-6 max-w-28 min-w-6 shrink-0 items-center gap-1.5 rounded-md px-1 text-ui-xs text-s3-muted hover:bg-s3-fill-2 hover:text-text", ROW_FOCUS)}
    >
      <span data-testid="sidebar-project-git" className="min-w-0 truncate font-mono">
        <span data-testid="project-git-branch">{view.branch}</span>
        {view.ahead > 0 ? (
          <>
            {" ↑"}
            <span data-testid="project-git-ahead">{view.ahead}</span>
          </>
        ) : null}
        {view.behind > 0 ? (
          <>
            {" ↓"}
            <span data-testid="project-git-behind">{view.behind}</span>
          </>
        ) : null}
      </span>
      {view.dirty > 0 ? <span aria-hidden="true" data-testid="project-git-dirty" className="size-1.5 shrink-0 rounded-full bg-s3-muted" /> : null}
    </button>
  );
}

/** A project and its threads under one folding heading. Right-click (or Shift+F10) opens the project's menu. */
function ProjectSection({ group, open, tree }: { group: ProjectGroup; open: boolean; tree: TreeContext }) {
  const { project, general } = group;
  const groupId = `sidebar-project-threads-${project.id}`;
  const counts = activityOf(group.nodes.flatMap((n) => [n.thread, ...n.children]));
  const activity = activityText(counts);
  // Folded, the heading carries the mark its rows would show.
  const lamp = open ? "idle" : activityLamp(counts);
  const heading = (
    <div data-testid="sidebar-project-header" data-project-id={project.id} className="group/project flex h-8 min-w-0 items-center rounded-lg hover:bg-s3-fill">
      <button
        type="button"
        data-testid="sidebar-project-toggle"
        data-nav-row=""
        aria-expanded={open}
        aria-controls={groupId}
        aria-label={activity === "" ? group.label : `${group.label}, ${activity}`}
        title={general ? undefined : `${project.name}\n${project.path}`}
        onClick={() => setProjectAccordion(project.id, !open)}
        className={cn("flex h-full min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-row text-text", ROW_FOCUS)}
      >
        <LeftCaret open={open} />
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span data-testid="sidebar-project-name" className="min-w-0 truncate font-medium">
            {group.label}
          </span>
          {lamp === "running" || lamp === "needs-you" ? <StatusGlyph data-testid="sidebar-project-activity" data-state={lamp} state={lamp} aria-hidden="true" /> : null}
        </span>
      </button>
      {general ? null : <GroupGit project={project} open={open} />}
    </div>
  );
  return (
    <div
      role="group"
      aria-label={group.label}
      data-testid="sidebar-project"
      data-project-id={project.id}
      data-project-name={project.name}
      data-general={general ? "" : undefined}
      data-open={open ? "true" : "false"}
      className="flex flex-col gap-0.5"
    >
      {general ? heading : <ProjectContextMenu project={project}>{heading}</ProjectContextMenu>}
      <div id={groupId} hidden={!open} data-testid="sidebar-project-threads">
        {!open ? null : group.nodes.length === 0 ? (
          <div className="flex h-8 items-center pl-9.5 text-ui-sm text-s3-muted">No threads</div>
        ) : (
          <ThreadTree label={group.label} nodes={group.nodes} {...tree} />
        )}
      </div>
    </div>
  );
}

/** A heading over a group of threads, with how many it holds. */
function GroupHeading({ label, count }: { label: string; count: number }) {
  return (
    <h3 className="flex h-7 items-center gap-2 px-2.5 text-ui-sm font-normal text-s3-muted">
      {label}
      <span className="tabular-nums opacity-65">{count}</span>
    </h3>
  );
}

const FOLDED: Readonly<Partial<Record<StatusGroup, IconName>>> = { later: "clock", done: "check" };
const TRIAGE: Readonly<Partial<Record<StatusGroup, TriageActions>>> = { "to-read": "inbox", later: "marked", done: "marked" };

/** Later and Done: one quiet row each, folded until opened (the choice is kept, as a project's is). */
function FoldedGroup({ icon, label, count, testId, children }: { icon: IconName; label: string; count: number; testId: string; children: ReactNode }) {
  const open = accordionOpen(useProjectAccordions(), testId, undefined);
  return (
    <>
      <button
        type="button"
        data-testid={testId}
        data-nav-row=""
        aria-expanded={open}
        aria-label={`${label}, ${count}`}
        onClick={() => setProjectAccordion(testId, !open)}
        className={cn("flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-row text-text-muted hover:bg-s3-fill hover:text-text", ROW_FOCUS)}
      >
        <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center text-s3-muted">
          <Icon name={icon} size="sm" />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        <span className="text-ui-xs text-s3-muted tabular-nums">{count}</span>
        <LeftCaret open={open} />
      </button>
      {open ? children : null}
    </>
  );
}

function ByStatus({ nodes, tree }: { nodes: ReadonlyArray<SidebarNode>; tree: TreeContext }) {
  // The minute clock brings a Later thread back when its time comes.
  const groups = statusGroups(nodes, useMinuteNow());
  return (
    <div className="flex flex-col gap-1.5">
      {groups.map((g) => {
        const triage = TRIAGE[g.key];
        const list = <ThreadTree label={g.label} nodes={g.nodes} {...tree} {...(triage === undefined ? {} : { triage })} />;
        const icon = FOLDED[g.key];
        return (
          <div key={g.key} role="group" aria-label={g.label} data-testid="sidebar-group" data-group={g.key} className="flex flex-col gap-0.5">
            {icon === undefined ? (
              <>
                <GroupHeading label={g.label} count={g.nodes.length} />
                {list}
              </>
            ) : (
              <FoldedGroup icon={icon} label={g.label} count={g.nodes.length} testId={`sidebar-group-${g.key}`}>
                {list}
              </FoldedGroup>
            )}
          </div>
        );
      })}
    </div>
  );
}

function ByDate({ nodes, tree }: { nodes: ReadonlyArray<SidebarNode>; tree: TreeContext }) {
  return (
    <div className="flex flex-col gap-1.5">
      {dateGroups(nodes, useMinuteNow()).map((g) => (
        <div key={g.key} role="group" aria-label={g.label} data-testid="sidebar-group" data-group={g.key} className="flex flex-col gap-0.5">
          <GroupHeading label={g.label} count={g.nodes.length} />
          <ThreadTree label={g.label} nodes={g.nodes} {...tree} />
        </div>
      ))}
    </div>
  );
}

/** The last row under the projects: add one. */
function AddProjectRow() {
  return (
    <button
      type="button"
      data-testid="add-project"
      data-nav-row=""
      onClick={() => addLocalProject()}
      className={cn("flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-ui-row text-s3-muted hover:bg-s3-fill hover:text-text", ROW_FOCUS)}
    >
      <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center">
        <Icon name="add" size="sm" />
      </span>
      Add a project
    </button>
  );
}

/**
 * A dragged pinned thread dropped anywhere on the list is unpinned (AFT-639). The plain list also
 * takes a thread at a place; one of its own put elsewhere makes the owner's order the sort.
 */
export function ThreadsSection({
  nodes,
  pinned,
  projects,
  currentProjectId,
  canAddProject,
  ...rest
}: {
  /** Every unpinned thread the workspace shows. */
  nodes: ReadonlyArray<SidebarNode>;
  /** The pinned ones, which may be dragged here. */
  pinned: ReadonlyArray<SidebarNode>;
  /** The workspace's projects, the daily threads' among them. */
  projects: ReadonlyArray<Project>;
  /** The project in front: its group is open until the owner folds it. */
  currentProjectId: string | undefined;
  canAddProject: boolean;
} & Omit<TreeContext, "sortBy">) {
  const stored = useThreadsView();
  const view = useMemo(() => effectiveView(stored, new Set(projects.map((p) => p.id))), [stored, projects]);
  const shown = useMemo(() => filterNodes(nodes, view), [nodes, view]);
  const agents = useMemo(() => [...new Set(nodes.flatMap((n) => [n.thread, ...n.children]).map((t) => t.agent))], [nodes]);
  const accordions = useProjectAccordions();
  const plain = view.groupBy === "none";
  /** While the list sorts itself, a thread unpinned goes where the sort has it. */
  const sortedBefore = (id: string): string | null => {
    const node = pinned.find((n) => n.thread.id === id);
    if (node === undefined) return null;
    const { pinnedAt: _pin, position: _place, ...thread } = node.thread;
    const order = orderNodes([...shown, { ...node, thread }], view.sortBy);
    return order[order.indexOf(id) + 1] ?? null;
  };
  const [over, drop, move] = usePinDrop({ zone: "chats", nodes, sortBy: view.sortBy, placed: plain, ...(view.sortBy === "manual" ? {} : { sortedBefore }) });
  const tree: TreeContext = { ...rest, sortBy: view.sortBy };
  const byProject = view.groupBy === "project";
  const filtered = isFiltered(view);
  return (
    <section
      data-testid="sidebar-recent"
      data-group-by={view.groupBy}
      aria-label="Threads"
      data-drop-over={over ? "true" : undefined}
      {...drop}
      className={cn("flex shrink-0 grow flex-col gap-0.5 rounded-lg", over && DROP_OVER)}
    >
      <div data-testid="sidebar-threads-header" data-move="threads-header" className="flex h-7 shrink-0 items-center gap-0.5 pr-0.5 pl-2.5">
        <h2 className="flex min-w-0 flex-1 items-center gap-2.5 text-ui-sm font-normal text-s3-muted">
          <span aria-hidden="true" className="flex size-4.5 shrink-0 items-center justify-center">
            <Icon name="chatCircle" size="sm" />
          </span>
          Threads
        </h2>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              data-testid="sidebar-group-project"
              aria-label="Group by project"
              aria-pressed={byProject}
              onClick={toggleGroupByProject}
              className={cn(HEAD_BUTTON, byProject && "bg-s3-fill text-text")}
            >
              <Icon name="folder" size="sm" weight={byProject ? "fill" : "regular"} />
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">Group by project</TooltipContent>
        </Tooltip>
        <ViewMenu view={view} projects={projects} agents={agents} />
      </div>
      <div data-testid="sidebar-list" data-move={plain ? undefined : "threads-list"} className="mt-1 flex flex-col">
        {filtered && shown.length === 0 ? (
          <div data-testid="sidebar-no-match" className="flex flex-col items-start gap-2 py-2 pl-9.5 text-ui-sm text-s3-muted">
            No threads match these filters
            <Button variant="secondary" size="sm" className="h-7 px-2.5 text-ui-sm" onClick={clearFilters}>
              Clear all
            </Button>
          </div>
        ) : byProject ? (
          <div data-testid="sidebar-projects" className="flex flex-col gap-1.5">
            {projectGroups(shown, projects, filtered).map((g) => (
              <ProjectSection key={g.key} group={g} open={accordionOpen(accordions, g.key, currentProjectId)} tree={tree} />
            ))}
            {canAddProject && !filtered ? <AddProjectRow /> : null}
          </div>
        ) : view.groupBy === "status" ? (
          <ByStatus nodes={shown} tree={tree} />
        ) : view.groupBy === "date" ? (
          <ByDate nodes={shown} tree={tree} />
        ) : (
          <ThreadTree label="Recent" nodes={shown} part="chats" onMove={move} {...tree} />
        )}
        {nodes.length === 0 && !byProject && !filtered ? (
          <p className="px-2.5 pl-9.5 text-ui-sm leading-8 text-s3-muted">No threads yet</p>
        ) : null}
      </div>
    </section>
  );
}
