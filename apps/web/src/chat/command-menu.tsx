import { COMMAND_SOURCE_LABELS, type ComposerCommand } from "@aftermath/contracts";
import { useEffect, useRef } from "react";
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
      className="absolute bottom-full left-0 z-20 mb-2 flex max-h-72 w-[26rem] max-w-full flex-col overflow-y-auto rounded-lg border border-border bg-surface p-1 shadow-lg"
    >
      {items.map((c, i) => (
        <div key={`${c.source}:${c.name}`} role="presentation">
          {i === 0 || items[i - 1]!.source !== c.source ? (
            <div role="presentation" data-testid="command-group" className="px-2 pt-1.5 pb-0.5 text-ui-xs font-medium text-text-muted">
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
              "flex cursor-default items-baseline gap-2 rounded-md px-2 py-1.5 text-[13px]",
              i === active ? "bg-surface-2 text-text" : "text-text-muted",
            )}
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onChoose(c);
            }}
          >
            <span className="shrink-0 font-mono text-text">/{c.name}</span>
            {c.argumentHint !== "" ? <span className="shrink-0 font-mono text-ui-xs text-text-muted">{c.argumentHint}</span> : null}
            <span className="min-w-0 flex-1 truncate text-ui-xs">{c.description}</span>
          </div>
        </div>
      ))}
    </div>
  );
}
