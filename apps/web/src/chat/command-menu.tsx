import { COMMAND_SOURCE_LABELS, type ComposerCommand } from "@aftermath/contracts";
import { useEffect, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";

/** Ids under the composer's own `useId`: several chat panels show at once. */
export const commandOptionId = (menuId: string, i: number): string => `${menuId}-cmd-${i}`;

/**
 * AFT-587: the "/" menu: the chat's commands, grouped by where they come from (the agent's
 * built-ins, the project's, the owner's, a plugin's, skills, Aftermath's fill-ins), each with its
 * description and argument hint. As the `@` menu, the input keeps focus (it reads the arrows,
 * Tab, Enter and Escape) and a row is chosen on mouse down.
 */
export function CommandMenu({
  id,
  items,
  active,
  onHover,
  onChoose,
}: {
  id: string;
  items: ReadonlyArray<ComposerCommand>;
  active: number;
  onHover: (i: number) => void;
  onChoose: (item: ComposerCommand) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, items.length]);
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label="Commands"
      data-testid="command-menu"
      className="absolute bottom-full left-0 z-20 mb-2 flex max-h-80 w-full flex-col overflow-y-auto rounded-card border border-control-ring bg-surface p-1.5 shadow-lg [scrollbar-width:none]"
    >
      {items.map((c, i) => (
        <div key={`${c.source}:${c.name}`} role="presentation">
          {i === 0 || items[i - 1]!.source !== c.source ? (
            <div role="presentation" data-testid="command-group" className="px-2.5 pt-2 pb-1 text-ui-sm text-text-muted">
              {COMMAND_SOURCE_LABELS[c.source]}
            </div>
          ) : null}
          <div
            id={commandOptionId(id, i)}
            role="option"
            aria-selected={i === active}
            data-testid="command-option"
            data-command={c.name}
            data-source={c.source}
            className={cn(
              "flex h-8.5 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-ui-base text-text",
              i === active && "bg-s3-fill",
            )}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onChoose(c);
            }}
          >
            <span className="shrink-0 font-medium">/{c.name}</span>
            {c.argumentHint !== "" ? <span className="shrink-0 text-text-muted">{c.argumentHint}</span> : null}
            <span className="min-w-0 flex-1 truncate text-text-muted">{c.description}</span>
            {i === active ? <Icon name="enter" size="sm" aria-hidden="true" className="shrink-0 text-text-muted" /> : null}
          </div>
        </div>
      ))}
    </div>
  );
}
