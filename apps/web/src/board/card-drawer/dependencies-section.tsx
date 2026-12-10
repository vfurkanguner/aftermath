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
import { COLUMN_ICON } from "./card-meta-bar";
import { DrawerSection } from "./drawer-section";
import { Icon } from "@/components/ui/icon";

/** The server's limit (`DependencyInvalid` past it). */
const DEPENDS_ON_MAX = 10;

const COPY = {
  heading: "Depends on",
  add: "Add",
  none: "Nothing. With auto-pull on, it starts as soon as a slot is free.",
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
      className="inline-flex h-6 max-w-full items-center gap-1 rounded-md border border-border pr-0.5 pl-2 text-[12px] text-text"
    >
      <Icon name="lock" className="size-3 shrink-0 text-text-muted" aria-hidden="true" />
      <span className="truncate">{title}</span>
      {dep !== undefined && columnIcon !== null ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-text-muted">
          <Icon name={columnIcon} className="size-3" aria-hidden="true" />
          {BOARD_COLUMN_LABELS[dep.column]}
        </span>
      ) : null}
      <button
        type="button"
        data-testid="drawer-dependency-remove"
        aria-label={COPY.remove(title)}
        onClick={() => onRemove(id)}
        className="flex size-5 shrink-0 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
      >
        <Icon name="close" className="size-3" aria-hidden="true" />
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

  return (
    <DrawerSection
      icon="dependency"
      title={COPY.heading}
      data-testid="drawer-depends-on"
      action={
        <DropdownMenu onOpenChange={(open) => (open ? setCandidates(candidatesOf(projectId, cardId)) : undefined)}>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="xs" variant="ghost" data-testid="drawer-depends-on-add">
              <Icon name="add" size="auto" aria-hidden="true" />
              {COPY.add}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" data-testid="drawer-depends-on-menu" className="max-w-72">
            {candidates.length === 0 ? <DropdownMenuLabel className="text-[12px]">{COPY.noCards}</DropdownMenuLabel> : null}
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
                  className="text-[12px]"
                >
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  <span className="shrink-0 text-[11px] text-text-muted">{BOARD_COLUMN_LABELS[c.column]}</span>
                </DropdownMenuCheckboxItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      }
    >
      {shown.length === 0 ? (
        <p className="text-[12px] text-text-muted">{COPY.none}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {shown.map((id) => (
            <DependencyChip key={id} projectId={projectId} id={id} onRemove={(d) => toggle(d, false)} />
          ))}
        </div>
      )}
    </DrawerSection>
  );
}
