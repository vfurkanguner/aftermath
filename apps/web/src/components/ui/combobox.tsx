"use client";

import * as React from "react";
import { Command as CommandPrimitive } from "cmdk";
import { Popover as PopoverPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { Icon, type IconName } from "./icon";
import { InModalDialogContext, useOverlayRoot } from "./overlay-root";
import { FIELD_TRIGGER } from "./select";
import { MENU_ROW_BASE, MenuRowIcon } from "./menu-row";
import { filterOptions, splitByRanges, toggleValue, type MatchRange } from "./combobox-match";

/*
 * A searchable picker: a field-like trigger (or the caller's own) opening a popover with a search
 * field over a list (UI v3: SidebarSlack's board picker, ComposerSlack's model and account
 * pickers, ChatSlack's "Run on" menu, GitSlack's branch and repo pickers). Built on cmdk for the
 * listbox roles and the keyboard (arrows, Home/End, Enter; Escape closes the popover), with its
 * own fuzzy filter so the matched letters are highlighted.
 *
 * Use it for long or searchable lists (projects, models, accounts, machines, branches, boards,
 * columns). Two to five fixed choices stay a segmented control or a `Select`.
 */

export type ComboboxOption = {
  /** The value handed to `onValueChange`. Unique in the list. */
  readonly value: string;
  /** The row's text: what the filter matches and highlights, and the trigger shows once chosen. */
  readonly label: string;
  /** More text the filter matches (an id, a path, an email), never shown. */
  readonly keywords?: ReadonlyArray<string>;
  /** A muted line under the label. */
  readonly description?: React.ReactNode;
  /** A leading icon: a semantic name or any node (an agent logo, an avatar). */
  readonly icon?: IconName | React.ReactElement;
  /** A right-aligned hint (a count, "Default", a time). */
  readonly meta?: React.ReactNode;
  /** The section the row is listed under; rows keep the order of their first appearance. */
  readonly group?: string;
  readonly disabled?: boolean;
  /** Ticked too, besides the chosen row: a list that answers more than one question (a machine and a project). */
  readonly current?: boolean;
  /** The row's `data-testid`. */
  readonly testId?: string;
  /** Extra `data-*` attributes for the row. */
  readonly data?: Readonly<Record<`data-${string}`, string | undefined>>;
};

/** A row under the list that runs an action instead of choosing ("Add account…", "New board"). */
export type ComboboxAction = {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName | React.ReactElement;
  readonly meta?: React.ReactNode;
  readonly onSelect: () => void;
  readonly testId?: string;
  readonly disabled?: boolean;
};

/** How a group is drawn: its heading (default: its name) and attributes for its element. */
export type ComboboxGroup = {
  readonly heading?: React.ReactNode;
  readonly testId?: string;
  readonly label?: string;
  readonly data?: Readonly<Record<`data-${string}`, string | undefined>>;
};

type Single = {
  multiple?: false;
  value: string | null | undefined;
  onValueChange: (value: string) => void;
};
type Multiple = {
  multiple: true;
  value: ReadonlyArray<string>;
  onValueChange: (value: string[]) => void;
};

export type ComboboxProps = (Single | Multiple) & {
  readonly options: ReadonlyArray<ComboboxOption>;
  /** The trigger's text while nothing is chosen. */
  readonly placeholder?: string;
  /** The search field's placeholder. */
  readonly searchPlaceholder?: string;
  /** Shown when nothing matches (or the list is empty). */
  readonly emptyText?: React.ReactNode;
  /** The list is still loading: a spinner row, and no empty state yet. */
  readonly loading?: boolean;
  /** Each keystroke in the search field (an async source refetches by it). */
  readonly onSearchChange?: (query: string) => void;
  /** `false`: the options are already filtered by the caller (an async search); no local filter. */
  readonly filter?: boolean;
  /** Adds a "Create …" row while the query names no existing option. */
  readonly onCreate?: (query: string) => void;
  readonly createLabel?: (query: string) => React.ReactNode;
  /** The Create row's `data-testid` (default `combobox-create`). */
  readonly createTestId?: string;
  /** Above the search field and the list: something to say or do first. */
  readonly header?: React.ReactNode;
  /** A muted note under the list (what the choice does). */
  readonly footer?: React.ReactNode;
  /** Per group name (`ComboboxOption.group`): its heading and attributes. */
  readonly groups?: Readonly<Record<string, ComboboxGroup>>;
  /** Rows under the list that run an action. */
  readonly actions?: ReadonlyArray<ComboboxAction>;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly disabled?: boolean;
  /** The caller's own trigger (a chip, an icon button), used as is (`asChild`). */
  readonly trigger?: React.ReactElement;
  /** The default trigger's leading icon. */
  readonly icon?: IconName | React.ReactElement;
  readonly size?: "xs" | "sm" | "default";
  /** The default trigger's text for the chosen option(s); default: the label(s). */
  readonly renderValue?: (selected: ReadonlyArray<ComboboxOption>) => React.ReactNode;
  /** The default trigger's classes. */
  readonly className?: string;
  readonly contentClassName?: string;
  readonly align?: "start" | "center" | "end";
  readonly side?: "top" | "right" | "bottom" | "left";
  readonly sideOffset?: number;
  /** Names the trigger and the list (screen readers). */
  readonly "aria-label"?: string;
  /** The default trigger's `data-testid`. */
  readonly "data-testid"?: string;
  /** More props for the default trigger (title, data attributes). */
  readonly triggerProps?: Omit<React.ComponentProps<"button">, "onClick" | "disabled">;
  /** Calling `onValueChange` even when picking the already-selected option (e.g. re-opening the active board). */
  readonly reselect?: boolean;
  /** The popover's `data-testid`. */
  readonly contentTestId?: string;
  /** The search field's `data-testid`. */
  readonly inputTestId?: string;
  /** Hide the search field (a short list that still wants the rich rows). */
  readonly searchable?: boolean;
};

const CREATE_VALUE = "\u0000create";
/** cmdk takes an empty item value as "use the row's text": an empty option value goes through this. */
const EMPTY_VALUE = "\u0000empty";
const toItemValue = (v: string): string => (v === "" ? EMPTY_VALUE : v);
const actionValue = (id: string) => `\u0000action:${id}`;

/** The label with its matched letters marked. */
function Highlighted({ label, ranges }: { label: string; ranges: ReadonlyArray<MatchRange> }) {
  if (ranges.length === 0) return <>{label}</>;
  return (
    <>
      {splitByRanges(label, ranges).map((p, i) =>
        p.hit ? (
          <mark key={i} data-slot="combobox-match" className="rounded-xs bg-transparent font-semibold text-text underline decoration-text-muted/60 underline-offset-2">
            {p.text}
          </mark>
        ) : (
          <React.Fragment key={i}>{p.text}</React.Fragment>
        ),
      )}
    </>
  );
}

function ComboboxRow({
  option,
  ranges,
  selected,
  multiple,
  onPick,
}: {
  option: ComboboxOption;
  ranges: ReadonlyArray<MatchRange>;
  selected: boolean;
  multiple: boolean;
  onPick: (value: string) => void;
}) {
  const labelId = React.useId();
  return (
    <CommandPrimitive.Item
      data-slot="combobox-item"
      data-testid={option.testId}
      data-value={option.value}
      data-checked={selected ? "true" : undefined}
      {...option.data}
      value={toItemValue(option.value)}
      disabled={option.disabled}
      // The option is named by its label alone (as a select's option is), not its muted line.
      aria-labelledby={labelId}
      onSelect={() => onPick(option.value)}
      className={cn(
        MENU_ROW_BASE,
        "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50 [&_svg:not([class*='text-'])]:text-text-muted",
        option.description !== undefined && "py-1.5",
      )}
    >
      {multiple ? (
        <span
          aria-hidden="true"
          className={cn(
            "flex size-4 shrink-0 items-center justify-center rounded-sm border border-sidebar-line",
            selected && "border-transparent bg-text text-bg",
          )}
        >
          {selected ? <Icon name="check" size="auto" className="size-3 text-bg" /> : null}
        </span>
      ) : null}
      {option.icon !== undefined && option.icon !== null ? <MenuRowIcon icon={option.icon} /> : null}
      <span className="flex min-w-0 flex-1 flex-col gap-px">
        <span id={labelId} className="truncate">
          <Highlighted label={option.label} ranges={ranges} />
        </span>
        {option.description !== undefined && option.description !== null ? (
          <span data-slot="menu-row-description" className="truncate text-ui-xs leading-snug text-text-muted">
            {option.description}
          </span>
        ) : null}
      </span>
      {option.meta !== undefined && option.meta !== null ? (
        <span data-slot="menu-row-meta" className="ml-auto shrink-0 pl-3 text-ui-sm text-text-muted tabular-nums">
          {option.meta}
        </span>
      ) : null}
      {!multiple ? (
        <span data-slot="menu-row-check" aria-hidden="true" className="ml-auto flex size-4 shrink-0 items-center justify-center">
          {selected || option.current === true ? <Icon name="check" size="sm" className="text-text" /> : null}
        </span>
      ) : null}
    </CommandPrimitive.Item>
  );
}

/** Groups in the order they first appear; ungrouped rows first. */
function groupRows<T extends { option: ComboboxOption }>(rows: ReadonlyArray<T>): ReadonlyArray<{ heading: string | undefined; rows: T[] }> {
  const groups = new Map<string | undefined, T[]>();
  for (const r of rows) {
    const key = r.option.group;
    const list = groups.get(key);
    if (list === undefined) groups.set(key, [r]);
    else list.push(r);
  }
  return [...groups.entries()].map(([heading, list]) => ({ heading, rows: list }));
}

function Combobox(props: ComboboxProps) {
  const {
    options,
    placeholder = "Choose…",
    searchPlaceholder = "Search…",
    emptyText = "No matches",
    loading = false,
    onSearchChange,
    filter = true,
    onCreate,
    createLabel = (q: string) => <>Create “{q}”</>,
    createTestId = "combobox-create",
    header,
    footer,
    actions = [],
    groups = {},
    disabled = false,
    trigger,
    icon,
    size = "default",
    renderValue,
    className,
    contentClassName,
    align = "start",
    side,
    sideOffset = 6,
    triggerProps,
    contentTestId,
    inputTestId,
    searchable = true,
  } = props;
  const ariaLabel = props["aria-label"];
  const multiple = props.multiple === true;
  const container = useOverlayRoot();
  const inDialog = React.useContext(InModalDialogContext);
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = props.open ?? uncontrolledOpen;
  const [query, setQuery] = React.useState("");
  const [active, setActive] = React.useState("");
  const listId = React.useId();

  const selectedValues: ReadonlyArray<string> = multiple
    ? (props.value as ReadonlyArray<string>)
    : props.value === null || props.value === undefined
      ? []
      : [props.value as string];
  const isSelected = (v: string) => selectedValues.includes(v);
  const selectedOptions = options.filter((o) => isSelected(o.value));

  const setOpen = (next: boolean) => {
    if (disabled && next) return;
    if (props.open === undefined) setUncontrolledOpen(next);
    props.onOpenChange?.(next);
  };

  // Opening starts on the chosen row with an empty search (set while rendering, before the list mounts).
  const [wasOpen, setWasOpen] = React.useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setQuery("");
      setActive(selectedValues[0] === undefined ? "" : toItemValue(selectedValues[0]));
    }
  }
  const listRef = React.useRef<HTMLDivElement | null>(null);
  // ...and scrolls it into view.
  React.useEffect(() => {
    if (!open) return;
    const id = requestAnimationFrame(() => {
      listRef.current?.querySelector('[data-checked="true"]')?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(id);
  }, [open]);

  const rows = filter
    ? filterOptions(options, query)
    : options.map((option) => ({ option, match: { score: 0, ranges: [] as ReadonlyArray<MatchRange> } }));
  const trimmed = query.trim();
  const exact = options.some((o) => o.label.toLowerCase() === trimmed.toLowerCase());
  const showCreate = onCreate !== undefined && trimmed !== "" && !exact;
  // A typed name that only loosely matches what exists is most likely new: Create comes first, so Enter makes it.
  const createFirst = showCreate && !rows.some((r) => r.match.score >= 600);

  const pick = (value: string) => {
    if (multiple) {
      (props.onValueChange as (v: string[]) => void)(toggleValue(props.value as ReadonlyArray<string>, value));
      return;
    }
    // As a select: picking the chosen row again only closes the list unless `reselect` is set.
    if (props.reselect === true || props.value !== value) (props.onValueChange as (v: string) => void)(value);
    setOpen(false);
  };

  const valueText =
    selectedOptions.length === 0
      ? null
      : renderValue !== undefined
        ? renderValue(selectedOptions)
        : multiple
          ? selectedOptions.map((o) => o.label).join(", ")
          : selectedOptions[0]!.label;
  const leading = icon ?? (multiple ? undefined : selectedOptions[0]?.icon);

  const defaultTrigger = (
    <button
      type="button"
      data-slot="combobox-trigger"
      data-size={size}
      data-testid={props["data-testid"]}
      data-placeholder={valueText === null ? "" : undefined}
      aria-label={ariaLabel}
      {...triggerProps}
      className={cn(FIELD_TRIGGER, "justify-between", className, triggerProps?.className)}
    >
      {leading !== undefined && leading !== null ? <MenuRowIcon icon={leading} className="size-4" /> : null}
      <span data-slot="combobox-value" className="min-w-0 flex-1 truncate text-left">
        {valueText ?? placeholder}
      </span>
      <Icon name="chevronUpDown" size="sm" className="ml-auto text-text-muted" />
    </button>
  );

  return (
    <PopoverPrimitive.Root open={open} onOpenChange={setOpen} modal={inDialog}>
      <PopoverPrimitive.Trigger
        asChild
        disabled={disabled}
        aria-haspopup="listbox"
        aria-controls={open ? listId : undefined}
      >
        {trigger ?? defaultTrigger}
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal container={container}>
        <PopoverPrimitive.Content
          data-slot="combobox-content"
          data-testid={contentTestId}
          aria-label={ariaLabel}
          align={align}
          side={side}
          sideOffset={sideOffset}
          collisionPadding={8}
          onOpenAutoFocus={(e) => {
            const content = e.currentTarget as HTMLElement | null;
            // What stands above the list comes first: it is read out, and Tab goes to its buttons.
            const first = header === undefined ? null : content?.querySelector<HTMLElement>("[data-autofocus]");
            if (searchable && first == null) return;
            // No search field: focus the list, so the arrows move through it.
            e.preventDefault();
            (first ?? content?.querySelector<HTMLElement>("[cmdk-root]"))?.focus();
          }}
          // At most 420 px either way, and never past the room the side has.
          style={{ maxHeight: "min(420px, var(--radix-popover-content-available-height))", maxWidth: "min(420px, var(--radix-popover-content-available-width))" }}
          className={cn(
            "z-50 flex w-(--radix-popover-trigger-width) min-w-64 origin-(--radix-popover-content-transform-origin) flex-col overflow-hidden rounded-xl border border-menu-border bg-menu-bg p-0 text-text shadow-menu outline-hidden",
            contentClassName,
          )}
        >
          {header}
          <CommandPrimitive
            data-slot="combobox"
            label={ariaLabel}
            shouldFilter={false}
            loop
            value={active}
            onValueChange={setActive}
            tabIndex={searchable ? undefined : -1}
            className="flex min-h-0 flex-1 flex-col outline-hidden"
          >
            {searchable ? (
              <div data-slot="combobox-input-wrapper" className="flex h-10 shrink-0 items-center gap-2 border-b border-sidebar-line px-3">
                <Icon name="search" size="sm" className="text-text-muted" />
                <CommandPrimitive.Input
                  data-slot="combobox-input"
                  data-testid={inputTestId}
                  value={query}
                  onValueChange={(q) => {
                    setQuery(q);
                    onSearchChange?.(q);
                  }}
                  placeholder={searchPlaceholder}
                  aria-label={ariaLabel === undefined ? searchPlaceholder : `Search ${ariaLabel.toLowerCase()}`}
                  className="h-full min-w-0 flex-1 bg-transparent text-ui-base text-text outline-hidden placeholder:text-text-muted"
                />
                {loading ? <Icon name="spinner" size="sm" className="animate-spin text-text-muted" aria-hidden="true" /> : null}
              </div>
            ) : null}
            <CommandPrimitive.List
              ref={listRef}
              id={listId}
              data-slot="combobox-list"
              aria-label={ariaLabel}
              className="min-h-0 flex-1 scroll-py-1.5 overflow-x-hidden overflow-y-auto p-1.5"
            >
              {loading && rows.length === 0 ? (
                <CommandPrimitive.Loading data-slot="combobox-loading" className="flex h-16 items-center justify-center gap-2 text-ui-sm text-text-muted">
                  <Icon name="spinner" size="sm" className="animate-spin" />
                  Loading…
                </CommandPrimitive.Loading>
              ) : null}
              {!loading && rows.length === 0 && !showCreate ? (
                <div data-slot="combobox-empty" role="presentation" className="flex h-16 items-center justify-center px-3 text-center text-ui-sm text-text-muted">
                  {emptyText}
                </div>
              ) : null}
              {showCreate && createFirst ? (
                <CommandPrimitive.Item
                  data-slot="combobox-item"
                  data-testid={createTestId}
                  value={CREATE_VALUE}
                  onSelect={() => {
                    onCreate?.(trimmed);
                    if (!multiple) setOpen(false);
                  }}
                  className={cn(MENU_ROW_BASE, "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50")}
                >
                  <MenuRowIcon icon="add" />
                  <span className="min-w-0 flex-1 truncate">{createLabel(trimmed)}</span>
                </CommandPrimitive.Item>
              ) : null}
              {groupRows(rows).map((g, gi) => (
                <CommandPrimitive.Group
                  key={g.heading ?? `\u0000${gi}`}
                  heading={g.heading === undefined ? undefined : (groups[g.heading]?.heading ?? g.heading)}
                  data-testid={g.heading === undefined ? undefined : groups[g.heading]?.testId}
                  aria-label={g.heading === undefined ? undefined : groups[g.heading]?.label}
                  {...(g.heading === undefined ? {} : groups[g.heading]?.data)}
                  className={cn(
                    "[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-ui-xs [&_[cmdk-group-heading]]:font-semibold [&_[cmdk-group-heading]]:text-text-muted",
                    gi > 0 && g.heading === undefined && "mt-1 border-t border-sidebar-line pt-1",
                  )}
                >
                  {g.rows.map(({ option, match }) => (
                    <ComboboxRow
                      key={option.value}
                      option={option}
                      ranges={match.ranges}
                      selected={isSelected(option.value)}
                      multiple={multiple}
                      onPick={pick}
                    />
                  ))}
                </CommandPrimitive.Group>
              ))}
              {showCreate && !createFirst ? (
                <CommandPrimitive.Item
                  data-slot="combobox-item"
                  data-testid={createTestId}
                  value={CREATE_VALUE}
                  onSelect={() => {
                    onCreate?.(trimmed);
                    if (!multiple) setOpen(false);
                  }}
                  className={cn(MENU_ROW_BASE, "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50")}
                >
                  <MenuRowIcon icon="add" />
                  <span className="min-w-0 flex-1 truncate">{createLabel(trimmed)}</span>
                </CommandPrimitive.Item>
              ) : null}
              {actions.length > 0 ? (
                <CommandPrimitive.Group data-slot="combobox-actions" className="mt-1 border-t border-sidebar-line pt-1">
                  {actions.map((a) => (
                    <CommandPrimitive.Item
                      key={a.id}
                      data-slot="combobox-item"
                      data-testid={a.testId}
                      value={actionValue(a.id)}
                      disabled={a.disabled}
                      onSelect={() => {
                        setOpen(false);
                        a.onSelect();
                      }}
                      className={cn(MENU_ROW_BASE, "data-[disabled=true]:pointer-events-none data-[disabled=true]:opacity-50")}
                    >
                      {a.icon !== undefined ? <MenuRowIcon icon={a.icon} /> : null}
                      <span className="min-w-0 flex-1 truncate">{a.label}</span>
                      {a.meta !== undefined ? <span className="ml-auto shrink-0 pl-3 text-ui-sm text-text-muted">{a.meta}</span> : null}
                    </CommandPrimitive.Item>
                  ))}
                </CommandPrimitive.Group>
              ) : null}
            </CommandPrimitive.List>
            {footer !== undefined && footer !== null ? (
              <div data-slot="combobox-footer" className="shrink-0 border-t border-sidebar-line px-3 py-2 text-ui-xs text-text-muted">
                {footer}
              </div>
            ) : null}
          </CommandPrimitive>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}

export { Combobox };
