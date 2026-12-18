import { Button } from "@/components/ui/button";
import type { Hue } from "@/components/ui/hue";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { TintedIcon } from "@/components/ui/tinted-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ChangeBadge, DirHeader, FileIcon, FilePath } from "./git-file";
import { dirGroupsOf } from "./git-status";
import { type GroupId, pathsOf, rowChange, rowKey, type ScmGroup, type ScmRow, splitPath } from "./scm-view";

/*
 * UI 2, UI 11: one group of the Changes view (Merge changes, Staged, Changes, Untracked) as a
 * `Section` with its kind's tinted icon, the files under a header line per folder (with its
 * count), each file a `ListItem`: its type's tinted icon, its name, its change as a tinted letter
 * badge, and Stage / Unstage / Discard on hover (always reachable by keyboard).
 */

type Selected = { readonly path: string; readonly side: "staged" | "unstaged" };

/** Each group's icon and hue: staged is ready (green), changes are edits (amber), untracked is new (teal), conflicts need a merge (orange). */
const GROUP_LOOK: Readonly<Record<GroupId, { readonly icon: IconName; readonly hue: Hue }>> = {
  conflicts: { icon: "warning", hue: "orange" },
  staged: { icon: "check", hue: "green" },
  changes: { icon: "fileEdit", hue: "amber" },
  untracked: { icon: "fileAdd", hue: "teal" },
};

/** An icon action of a row or a group: named, with a tooltip. */
function RowAction({
  label,
  icon,
  testId,
  disabled,
  onClick,
}: {
  readonly label: string;
  readonly icon: IconName;
  readonly testId: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon-xs" data-testid={testId} aria-label={label} disabled={disabled} onClick={onClick}>
          <Icon name={icon} size="sm" />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export function ScmGroupSection({
  group,
  readOnly,
  selected,
  onSelect,
  onStage,
  onUnstage,
  onDiscard,
}: {
  readonly group: ScmGroup;
  readonly readOnly: boolean;
  readonly selected: Selected | null;
  readonly onSelect: (row: ScmRow) => void;
  readonly onStage: (paths: ReadonlyArray<string>) => void;
  readonly onUnstage: (paths: ReadonlyArray<string>) => void;
  readonly onDiscard: (paths: ReadonlyArray<string>) => void;
}) {
  const all = group.rows.flatMap(pathsOf);
  const canStage = group.id === "changes" || group.id === "untracked" || group.id === "conflicts";
  const canDiscard = group.id === "changes" || group.id === "untracked";
  const plural = group.rows.length === 1 ? "file" : "files";
  const look = GROUP_LOOK[group.id];
  const dirs = dirGroupsOf(group.rows, (r) => splitPath(r.entry.path).dir);

  const fileRow = (row: ScmRow, nested: boolean) => {
    const isSelected = selected?.path === row.entry.path && selected.side === row.side;
    const change = rowChange(row);
    const renamed = row.entry.origPath !== undefined && row.group === "staged";
    return (
      <li
        key={rowKey(row)}
        data-testid="scm-row"
        data-path={row.entry.path}
        data-group={group.id}
        data-change={change}
        data-selected={isSelected || undefined}
        className="group/row relative flex items-center"
      >
        <ListItem
          asChild
          selected={isSelected}
          icon={<FileIcon path={row.entry.path} />}
          title={<FilePath path={row.entry.path} {...(renamed ? { from: row.entry.origPath } : {})} showDir={false} />}
          trailing={<ChangeBadge data-testid="scm-row-status" change={change} />}
          className={nested ? "py-1.5 pl-6" : "py-1.5"}
        >
          <button type="button" aria-current={isSelected || undefined} onClick={() => onSelect(row)} />
        </ListItem>
        {/* Over the row's end on hover or focus, so the path keeps the whole width otherwise.
            On a touch screen, where nothing hovers, they always show: a tap never lands on
            an action it cannot see. */}
        <span className="absolute right-10 flex items-center gap-0.5 rounded-md bg-surface-2 opacity-0 transition-opacity duration-(--motion-fast) ease-(--motion-easing) group-hover/row:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100">
          {group.id === "staged" ? (
            <RowAction label="Unstage" icon="minus" testId="scm-row-unstage" disabled={readOnly} onClick={() => onUnstage(pathsOf(row))} />
          ) : null}
          {canDiscard ? (
            <RowAction label="Discard changes" icon="discard" testId="scm-row-discard" disabled={readOnly} onClick={() => onDiscard(pathsOf(row))} />
          ) : null}
          {canStage ? (
            <RowAction label="Stage" icon="add" testId="scm-row-stage" disabled={readOnly} onClick={() => onStage(pathsOf(row))} />
          ) : null}
        </span>
      </li>
    );
  };

  return (
    <Section
      data-testid={`scm-group-${group.id}`}
      title={group.title}
      // Straight under the Git page's h1 (axe heading-order).
      level={2}
      icon={<TintedIcon name={look.icon} hue={look.hue} size="sm" />}
      description={`${group.rows.length} ${plural}`}
      actions={
        <>
          {group.id === "staged" ? (
            <RowAction label="Unstage all" icon="minus" testId="scm-group-unstage" disabled={readOnly} onClick={() => onUnstage(all)} />
          ) : null}
          {canDiscard ? (
            <RowAction label="Discard all" icon="discard" testId="scm-group-discard" disabled={readOnly} onClick={() => onDiscard(all)} />
          ) : null}
          {canStage ? (
            <RowAction label="Stage all" icon="add" testId="scm-group-stage" disabled={readOnly} onClick={() => onStage(all)} />
          ) : null}
        </>
      }
    >
      <ul className="flex flex-col p-1">
        {dirs.flatMap((d) =>
          d.dir === ""
            ? d.items.map((row) => fileRow(row, false))
            : [
                <li key={`dir:${d.dir}`} className="flex flex-col">
                  <ul className="flex flex-col">
                    <DirHeader dir={d.dir} count={d.items.length} />
                    {d.items.map((row) => fileRow(row, true))}
                  </ul>
                </li>,
              ],
        )}
      </ul>
    </Section>
  );
}
