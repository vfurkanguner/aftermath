import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { StatusBadge } from "@/components/ui/status";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { fileIconOf } from "./file-icon";
import { pathsOf, rowBadge, rowKey, type ScmGroup, type ScmRow, splitPath } from "./scm-view";

/*
 * UI 2: one group of the Changes view (Merge changes, Staged, Changes, Untracked) as a `Section`,
 * each file a `ListItem`: its type's icon, the path (folder dimmed, name bold), its status letter
 * as a `StatusBadge`, and Stage / Unstage / Discard on hover (always reachable by keyboard).
 */

type Selected = { readonly path: string; readonly side: "staged" | "unstaged" };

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
  return (
    <Section
      data-testid={`scm-group-${group.id}`}
      title={group.title}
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
        {group.rows.map((row) => {
          const isSelected = selected?.path === row.entry.path && selected.side === row.side;
          const badge = rowBadge(row);
          const { dir, name } = splitPath(row.entry.path);
          const renamed = row.entry.origPath !== undefined && row.group === "staged";
          return (
            <li
              key={rowKey(row)}
              data-testid="scm-row"
              data-path={row.entry.path}
              data-group={group.id}
              data-selected={isSelected || undefined}
              className="group/row relative flex items-center"
            >
              <ListItem
                asChild
                selected={isSelected}
                icon={<Icon name={fileIconOf(row.entry.path)} />}
                title={
                  <span title={renamed ? `${row.entry.origPath} → ${row.entry.path}` : row.entry.path}>
                    {renamed ? <span className="text-text-muted">{`${row.entry.origPath} → `}</span> : null}
                    <span className="font-medium">{name}</span>
                    {dir !== "" ? <span className="pl-1.5 text-ui-sm text-text-muted">{dir}</span> : null}
                  </span>
                }
                trailing={
                  <StatusBadge tone={badge.tone} className="w-5 justify-center px-0 font-mono" aria-label={badge.label} title={badge.label}>
                    {badge.letter}
                  </StatusBadge>
                }
                className="py-1.5 pr-3"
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
        })}
      </ul>
    </Section>
  );
}
