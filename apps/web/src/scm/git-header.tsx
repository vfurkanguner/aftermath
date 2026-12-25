import type { ScmBranchHeader, ScmCardTarget, ScmTarget } from "@aftermath/contracts";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { Kbd, KbdGroup } from "@/components/ui/kbd";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { SCM_KEYS } from "./scm-keys";
import { headerText, type SyncAction, type SyncKind } from "./scm-view";

/*
 * The Git page's header: which project, which branch, and one button for the branch's next step
 * (pull, push, publish, fetch), then the page's tabs at its end. Everything else that was a header
 * button (undo, a plain fetch) is in the Changes list's "…".
 */

/** The page's tabs; `changes` is Code (the changes and the history), `pr` the pull requests. */
export type GitTab = "changes" | "branches" | "pr" | "issues";
const TABS: ReadonlyArray<{ readonly value: GitTab; readonly label: string; readonly icon: IconName }> = [
  { value: "changes", label: "Code", icon: "code" },
  { value: "branches", label: "Branches", icon: "branch" },
  { value: "pr", label: "Pull requests", icon: "pullRequest" },
  { value: "issues", label: "Issues", icon: "issue" },
];

/** One of the three header buttons: an icon, two lines, and what ends it. */
function HeaderButton({
  icon,
  over,
  under,
  end,
  className,
  ...props
}: ComponentProps<"button"> & { readonly icon: ReactNode; readonly over: ReactNode; readonly under: ReactNode; readonly end?: ReactNode }) {
  return (
    <Button
      type="button"
      variant="ghost"
      className={cn(
        "h-full min-w-0 shrink justify-start gap-2.75 rounded-none border-r border-sidebar-line py-0 pr-3 pl-4 text-left focus-visible:ring-inset has-[>svg]:pr-3 has-[>svg]:pl-4 disabled:opacity-100 data-[state=open]:bg-s3-fill",
        className,
      )}
      {...props}
    >
      <span className="flex shrink-0 text-s3-muted">{icon}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        {over}
        {under}
      </span>
      {end}
    </Button>
  );
}

const Quiet = ({ children }: { readonly children: ReactNode }) => <span className="truncate text-ui-xs text-s3-muted">{children}</span>;
const Strong = ({ children }: { readonly children: ReactNode }) => <span className="truncate text-ui-base font-semibold text-text">{children}</span>;
const Caret = () => <Icon name="chevronDown" size="sm" className="text-s3-muted" />;

/** The project picker: every project of the workspace, and this project's card worktrees. */
export function ProjectButton({
  projects,
  projectId,
  projectName,
  targets,
  target,
  onPickProject,
  onPickTarget,
}: {
  readonly projects: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly projectId: string;
  readonly projectName: string;
  readonly targets: ReadonlyArray<ScmCardTarget>;
  readonly target: ScmTarget;
  readonly onPickProject: (id: string) => void;
  readonly onPickTarget: (t: ScmTarget) => void;
}) {
  const card = target.kind === "card" ? targets.find((t) => t.cardId === target.cardId) : undefined;
  const pick = (v: string) => {
    if (v.startsWith("card:")) onPickTarget({ kind: "card", cardId: v.slice(5) });
    else if (v.slice(8) === projectId) onPickTarget({ kind: "project" });
    else onPickProject(v.slice(8));
  };
  return (
    <Combobox
      aria-label="Projects"
      align="start"
      contentClassName="w-72"
      searchPlaceholder="Find a project or card…"
      emptyText="No projects match"
      value={target.kind === "project" ? `project:${projectId}` : `card:${target.cardId}`}
      onValueChange={pick}
      trigger={
        <HeaderButton
          data-testid="scm-target"
          className="w-72.5"
          icon={<Icon name={target.kind === "project" ? "folder" : "worktree"} size="sm" />}
          over={<Quiet>{target.kind === "project" ? "Current project" : `Card in ${projectName}`}</Quiet>}
          under={
            <span data-testid="git-repo" className="flex min-w-0">
              <Strong>{target.kind === "project" ? projectName : (card?.title ?? "Card worktree")}</Strong>
            </span>
          }
          end={<Caret />}
        />
      }
      options={[
        ...projects.map((p) => ({
          value: `project:${p.id}`,
          label: p.name,
          icon: "folder" as const,
          group: targets.length > 0 ? "Projects" : undefined,
          testId: "git-repo-item",
          data: { "data-project-id": p.id },
        })),
        ...targets.map((t) => ({
          value: `card:${t.cardId}`,
          label: t.title,
          icon: "worktree" as const,
          description: `${t.column}${t.running ? " · running" : ""}`,
          group: "Card worktrees",
          testId: "git-repo-card",
          data: { "data-card-id": t.cardId },
        })),
      ]}
    />
  );
}

/** The branch: `menu` wraps the button with the branch picker; a card's worktree has its own branch only. */
export function BranchButton({
  header,
  busy,
  menu,
}: {
  readonly header: ScmBranchHeader;
  readonly busy: boolean;
  readonly menu: ((trigger: ReactElement) => ReactNode) | null;
}) {
  const branch = header.branch ?? (header.oid === null ? "No branch" : `At ${header.oid.slice(0, 7)}`);
  const button = (
    <HeaderButton
      data-testid="scm-branch-button"
      className="w-47.5"
      disabled={busy || menu === null}
      icon={<Icon name="branch" size="sm" />}
      over={<Quiet>Current branch</Quiet>}
      under={<Strong>{branch}</Strong>}
      end={menu === null ? undefined : <Caret />}
    />
  );
  return (
    <>
      <span data-testid="scm-header" className="sr-only">
        {headerText(header)}
      </span>
      {menu === null ? button : menu(button)}
    </>
  );
}

const SYNC_ICON: Readonly<Record<SyncKind, IconName>> = { merge: "push", publish: "publish", push: "push", pull: "pull", fetch: "refresh", none: "push" };
const SYNC_TEST_ID: Readonly<Record<SyncKind, string>> = { merge: "scm-merging", publish: "scm-push", push: "scm-push", pull: "scm-pull", fetch: "scm-fetch", none: "scm-push" };

/** The branch's next step, in one button. */
export function SyncButton({ action, busy, disabled, onRun }: { readonly action: SyncAction; readonly busy: boolean; readonly disabled: boolean; readonly onRun: () => void }) {
  const idle = action.kind === "merge" || action.kind === "none";
  const keys = action.kind === "pull" ? SCM_KEYS.pull : action.kind === "fetch" ? SCM_KEYS.fetch : SCM_KEYS.push;
  const count = action.up > 0 ? action.up : action.down;
  const button = (
    <HeaderButton
      data-testid={SYNC_TEST_ID[action.kind]}
      data-sync={action.kind}
      data-busy={busy || undefined}
      className="w-50"
      disabled={idle || disabled}
      onClick={onRun}
      icon={busy ? <Spinner className="size-icon-sm" /> : <Icon name={SYNC_ICON[action.kind]} size="sm" />}
      over={<Strong>{action.title}</Strong>}
      under={
        <span data-testid="scm-sync-line" className="flex min-w-0">
          <Quiet>{action.sub}</Quiet>
        </span>
      }
      end={
        count === 0 ? undefined : (
          <span
            data-testid={action.up > 0 ? "scm-ahead" : "scm-behind"}
            aria-label={action.up > 0 ? `${count} to push` : `${count} to pull`}
            className="inline-flex h-5 shrink-0 items-center gap-0.75 rounded-full bg-s3-fill px-1.75 text-ui-sm text-text tabular-nums"
          >
            {count}
            <Icon name={action.up > 0 ? "push" : "pull"} size="auto" className="size-2.5" />
          </span>
        )
      }
    />
  );
  if (idle) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent className="flex items-center gap-2">
        {action.title}
        <KbdGroup>
          {keys.map((k) => (
            <Kbd key={k}>{k}</Kbd>
          ))}
        </KbdGroup>
      </TooltipContent>
    </Tooltip>
  );
}

/** Code, Branches, Pull requests, Issues. In a narrow page the icons stay and the words are for screen readers. */
export function HeaderTabs({ tab, counts, onTab }: { readonly tab: GitTab; readonly counts: Readonly<Partial<Record<GitTab, number | null>>>; readonly onTab: (t: GitTab) => void }) {
  return (
    <Tabs value={tab} onValueChange={(v) => onTab(v as GitTab)} className="ml-auto shrink-0 justify-center gap-0 px-3">
      <TabsList aria-label="Git" className="h-7.5 gap-px bg-transparent p-0">
        {TABS.map((t) => {
          const count = counts[t.value] ?? 0;
          return (
            // No TabsContent: each tab's body renders on its own, so no aria-controls naming a panel that is not in the DOM.
            <TabsTrigger
              key={t.value}
              value={t.value}
              aria-controls={undefined}
              title={t.label}
              data-testid={`scm-tab-${t.value}`}
              className="h-7.5 min-w-0 flex-none rounded-lg px-2.25 hover:bg-s3-fill data-[state=active]:bg-s3-fill"
            >
              <Icon name={t.icon} size="sm" data-tab-icon={t.icon} />
              <span className="sr-only @5xl:not-sr-only">{t.label}</span>
              {count > 0 ? <span className="font-normal text-s3-muted tabular-nums">{count}</span> : null}
            </TabsTrigger>
          );
        })}
      </TabsList>
    </Tabs>
  );
}
