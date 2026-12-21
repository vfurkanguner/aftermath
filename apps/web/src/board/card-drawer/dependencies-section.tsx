import { BOARD_COLUMN_LABELS, BOARD_COLUMNS, type BoardColumn } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { getBoardCard, getShownLists, useBoardCard } from "@/data/board";
import { Icon } from "@/components/ui/icon";
import { DetailRow } from "./detail-row";
import { COLUMN_ICON } from "./drawer-header";

/** The server's limit (`DependencyInvalid` past it). */
const DEPENDS_ON_MAX = 10;

const COPY = {
  heading: "Depends on",
  add: "Add",
  none: "None",
  noneHint: "With auto-pull on, it starts as soon as a slot is free.",
  noCards: "No other cards on this board.",
  remove: (title: string) => `Remove dependency on ${title}`,
};

/** One dependency, by its current title (a renamed card is renamed here too). */
function DependencyChip({
  projectId,
  id,
  onRemove,
}: {
  projectId: string;
  id: string;
  onRemove: (id: string) => void;
}) {
  const dep = useBoardCard(projectId, id);
  const title = dep?.title ?? id;
  const columnIcon = dep !== undefined ? COLUMN_ICON[dep.column] : null;
  return (
    <span
      data-testid="drawer-dependency"
      data-card-id={id}
      title={dep !== undefined ? `${title} (${BOARD_COLUMN_LABELS[dep.column]})` : title}
      className="inline-flex h-7 max-w-full items-center gap-1.5 rounded-full border border-border bg-s3-fill pr-0.5 pl-2.5 text-ui-sm text-text"
    >
      {columnIcon !== null ? (
        <Icon name={columnIcon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
      ) : (
        <Icon name="dependency" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
      )}
      <span className="truncate">{title}</span>
      {dep !== undefined ? <span className="shrink-0 text-text-muted">{BOARD_COLUMN_LABELS[dep.column]}</span> : null}
      <button
        type="button"
        data-testid="drawer-dependency-remove"
        aria-label={COPY.remove(title)}
        onClick={() => onRemove(id)}
        className="flex size-6 shrink-0 items-center justify-center rounded-full text-text-muted hover:bg-control-hover hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <Icon name="close" size="sm" aria-hidden="true" />
      </button>
    </span>
  );
}

interface Candidate {
  readonly id: string;
  readonly title: string;
  readonly column: BoardColumn;
}

/** The board's other cards, in board order: read when the menu opens. */
const candidatesOf = (projectId: string, cardId: string): ReadonlyArray<Candidate> => {
  const lists = getShownLists(projectId);
  const out: Candidate[] = [];
  for (const column of BOARD_COLUMNS) {
    for (const id of lists[column]) {
      if (id === cardId) continue;
      const c = getBoardCard(projectId, id);
      if (c !== undefined) out.push({ id, title: c.title, column });
    }
  }
  return out;
};

/**
 * "Depends on" (C1 dispatcher): a multi-select of the same board's cards. Each change is sent at
 * once (`UpdateCard{ dependsOn }`, the whole list); the server refuses loops and more than 10, and
 * the drawer shows its words. Shown at once, put back if refused.
 */
export interface DependenciesSectionProps {
  readonly projectId: string;
  readonly cardId: string;
  readonly dependsOn: ReadonlyArray<string>;
  /** Sends the new list; resolves false when it was refused. */
  readonly onChange: (ids: ReadonlyArray<string>) => Promise<boolean>;
}

export function DependenciesSection({ projectId, cardId, dependsOn, onChange }: DependenciesSectionProps) {
  const [shown, setShown] = useState<ReadonlyArray<string>>(dependsOn);
  const shownRef = useRef(shown);
  const [candidates, setCandidates] = useState<ReadonlyArray<Candidate>>([]);
  const serverKey = dependsOn.join(",");
  // The snapshot's list wins whenever it changes (here, another window, or an agent).
  useEffect(() => {
    shownRef.current = dependsOn;
    setShown(dependsOn);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverKey]);

  const send = (next: ReadonlyArray<string>) => {
    shownRef.current = next;
    setShown(next);
    void onChange(next).then((ok) => {
      if (!ok && shownRef.current === next) {
        shownRef.current = dependsOn;
        setShown(dependsOn);
      }
    });
  };
  const toggle = (id: string, on: boolean) => {
    const now = shownRef.current;
    send(on ? (now.includes(id) ? now : [...now, id]) : now.filter((d) => d !== id));
  };

  const count = shown.length === 0 ? COPY.none : `${shown.length} card${shown.length === 1 ? "" : "s"}`;
  return (
    <DetailRow
      label={COPY.heading}
      hint={shown.length > 0 ? <span data-testid="drawer-meta-depends">{count}</span> : undefined}
      data-testid="drawer-depends-on"
    >
      {shown.length === 0 ? (
        <span data-testid="drawer-meta-depends" title={COPY.noneHint} className="text-text-muted">
          {count}
        </span>
      ) : null}
      {shown.map((id) => (
        <DependencyChip key={id} projectId={projectId} id={id} onRemove={(d) => toggle(d, false)} />
      ))}
      <DropdownMenu onOpenChange={(open) => (open ? setCandidates(candidatesOf(projectId, cardId)) : undefined)}>
        <DropdownMenuTrigger asChild>
          <Button type="button" size="xs" variant="ghost" data-testid="drawer-depends-on-add" className="-my-0.75 text-ui-sm">
            <Icon name="add" size="sm" aria-hidden="true" />
            {COPY.add}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" data-testid="drawer-depends-on-menu" className="max-w-72">
          {candidates.length === 0 ? <DropdownMenuLabel className="text-ui-base">{COPY.noCards}</DropdownMenuLabel> : null}
          {candidates.map((c) => {
            const checked = shown.includes(c.id);
            return (
              <DropdownMenuCheckboxItem
                key={c.id}
                data-testid="drawer-depends-on-option"
                data-card-id={c.id}
                checked={checked}
                disabled={!checked && shown.length >= DEPENDS_ON_MAX}
                // Stays open: several can be picked in a row.
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(on) => toggle(c.id, on === true)}
                className="text-ui-base"
              >
                <span className="min-w-0 flex-1 truncate">{c.title}</span>
                <span className="shrink-0 text-ui-sm text-text-muted">{BOARD_COLUMN_LABELS[c.column]}</span>
              </DropdownMenuCheckboxItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>
    </DetailRow>
  );
}
