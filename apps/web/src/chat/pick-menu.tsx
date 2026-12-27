import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { Icon } from "@/components/ui/icon";
import { riseIn } from "@/motion/small-motion";

/** How long after the row above a new row starts to rise, and the last row that still waits. */
const ROW_STAGGER_MS = 20;
const ROW_STAGGER_MAX = 8;

export interface PickRow {
  readonly key: string;
  /** A heading stands over the first row of each group. */
  readonly group: string;
  /** The option's own `data-*` attributes. */
  readonly data: Readonly<Record<`data-${string}`, string | undefined>>;
  readonly content: ReactNode;
}

/** A row and its group's heading; it rises in once, when it first comes. */
function Arriving({ i, children }: { readonly i: number; readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const first = useRef(i);
  useLayoutEffect(() => riseIn(ref.current, Math.min(first.current, ROW_STAGGER_MAX) * ROW_STAGGER_MS), []);
  return (
    <div ref={ref} role="presentation" className="shrink-0">
      {children}
    </div>
  );
}

/**
 * The list over the composer that `@` and `/` open. The input keeps focus throughout (the arrows,
 * Enter and Escape are read there, `aria-activedescendant` names the active row), so a row is chosen
 * on mouse down before the input could blur. One highlight slides from row to row.
 */
export function PickMenu({
  name,
  label,
  id,
  optionId,
  rows,
  active,
  onHover,
  onChoose,
}: {
  /** The start of its test ids. */
  readonly name: string;
  readonly label: string;
  readonly id: string;
  readonly optionId: (i: number) => string;
  readonly rows: ReadonlyArray<PickRow>;
  readonly active: number;
  readonly onHover: (i: number) => void;
  readonly onChoose: (i: number) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const highlight = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => riseIn(list.current), []);
  useLayoutEffect(() => {
    const row = list.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (row == null || highlight.current === null) return;
    // While its wrapper rises in, a row measures from the wrapper and not from the list.
    const above = row.offsetParent === list.current ? 0 : (row.parentElement?.offsetTop ?? 0);
    highlight.current.style.translate = `0 ${above + row.offsetTop}px`;
  }, [active, rows]);
  // The list scrolls past its height; the arrows must never move the active row out of sight.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active, rows.length]);
  return (
    <div
      ref={list}
      id={id}
      role="listbox"
      aria-label={label}
      data-testid={`${name}-menu`}
      className="absolute bottom-full left-0 z-20 mb-2 flex max-h-80 w-full flex-col overflow-y-auto rounded-card border border-control-ring bg-surface p-1.5 shadow-lg [scrollbar-width:none]"
    >
      <div
        ref={highlight}
        role="presentation"
        data-testid={`${name}-highlight`}
        className="absolute inset-x-1.5 top-0 h-8.5 rounded-lg bg-s3-fill transition-[translate] duration-(--motion-fast) ease-(--motion-easing)"
      />
      {rows.map((row, i) => (
        <Arriving key={row.key} i={i}>
          {i > 0 && rows[i - 1]!.group === row.group ? null : (
            <div role="presentation" data-testid={`${name}-group`} className="flex h-7.5 shrink-0 items-center px-2.5 text-ui-base text-text-muted">
              {row.group}
            </div>
          )}
          <div
            id={optionId(i)}
            role="option"
            aria-selected={i === active}
            data-testid={`${name}-option`}
            {...row.data}
            className="relative flex h-8.5 cursor-default items-center gap-2.5 rounded-lg px-2.5 text-ui-base text-text"
            onMouseEnter={() => onHover(i)}
            onMouseDown={(e) => {
              e.preventDefault();
              onChoose(i);
            }}
          >
            {row.content}
            {i === active ? <Icon name="enter" size="sm" aria-hidden="true" className="ml-auto shrink-0 text-text-muted" /> : null}
          </div>
        </Arriving>
      ))}
    </div>
  );
}
