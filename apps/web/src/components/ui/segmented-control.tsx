import * as React from "react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";
import { enterRovingGroup } from "./roving-entry";

/*
 * Two looks of one control: a row of options on a sunken track, the chosen one a flat wash
 * (UI v3: `--segment-current`, the current fill over the track; no lift).
 *
 * SegmentedControl: pick one value (a view mode, a filter). A radio group: the arrows move and
 * choose, Tab leaves the group. Tabs: switch between panels of content (`TabsContent`); the arrows
 * move and show. Use Tabs only when each option owns a panel.
 */

const TRACK = "inline-flex h-8 w-fit items-center gap-0.5 rounded-lg bg-surface-2 p-0.5";
const SEGMENT =
  "inline-flex h-7 min-w-12 flex-1 items-center justify-center gap-1.5 rounded-md px-3 text-ui-base font-medium whitespace-nowrap text-text-muted outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-segment-current data-[state=active]:text-text data-[state=checked]:bg-segment-current data-[state=checked]:text-text [&_svg]:pointer-events-none [&_svg]:size-icon-sm [&_svg]:shrink-0";

/* UI v2 `.seg.sm` (a page's filter row: Usage, Pull requests, Scheduled): a 28 px track, 24 px segments, 12 px words. */
const TRACK_SM = "h-7";
const SEGMENT_SM = "h-6 min-w-0 px-2 text-ui-sm";

/** `stop`: the segment that takes Tab: the chosen one, else the first enabled (WAI-ARIA radio group). */
type SegmentedContextValue = { value: string; stop: string; size: "default" | "sm"; select: (value: string) => void };
const SegmentedContext = React.createContext<SegmentedContextValue | null>(null);

/**
 * A radio group drawn as segments. One tab stop (the chosen segment); ArrowRight/ArrowDown and
 * ArrowLeft/ArrowUp choose the next/previous enabled segment and move focus to it, wrapping;
 * Home and End choose the first and last. With nothing chosen, the first enabled segment is the
 * tab stop. Needs a name (`aria-label`).
 */
function SegmentedControl({
  value: valueProp,
  defaultValue,
  onValueChange,
  className,
  onKeyDown,
  size = "default",
  ...props
}: Omit<React.ComponentProps<"div">, "defaultValue"> & {
  readonly size?: "default" | "sm";
  readonly value?: string;
  readonly defaultValue?: string;
  readonly onValueChange?: (value: string) => void;
}) {
  const [inner, setInner] = React.useState(defaultValue ?? "");
  const value = valueProp ?? inner;
  const select = React.useCallback(
    (next: string) => {
      if (valueProp === undefined) setInner(next);
      onValueChange?.(next);
    },
    [valueProp, onValueChange],
  );
  const group = React.useRef<HTMLDivElement>(null);
  const [firstEnabled, setFirstEnabled] = React.useState("");
  React.useLayoutEffect(() => {
    const items = Array.from(group.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)') ?? []);
    const next = items.some((el) => el.dataset.value === value) ? value : (items[0]?.dataset.value ?? "");
    setFirstEnabled(next);
  });
  const stop = firstEnabled === "" ? value : firstEnabled;
  const ctx = React.useMemo(() => ({ value, stop, size, select }), [value, stop, size, select]);
  return (
    <SegmentedContext.Provider value={ctx}>
      <div
        ref={group}
        role="radiogroup"
        data-slot="segmented-control"
        data-size={size}
        className={cn(TRACK, size === "sm" && TRACK_SM, className)}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented) return;
          const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
          if (step === 0 && e.key !== "Home" && e.key !== "End") return;
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'));
          if (items.length === 0) return;
          const at = items.findIndex((el) => el === document.activeElement);
          const index =
            e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : (Math.max(at, 0) + step + items.length) % items.length;
          const target = items[index]!;
          e.preventDefault();
          target.focus();
          select(target.dataset.value ?? "");
        }}
        {...props}
      />
    </SegmentedContext.Provider>
  );
}

function SegmentedControlItem({
  value,
  className,
  onClick,
  ...props
}: Omit<React.ComponentProps<"button">, "value"> & { readonly value: string }) {
  const ctx = React.useContext(SegmentedContext);
  const checked = ctx?.value === value;
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      data-state={checked ? "checked" : "unchecked"}
      data-value={value}
      data-slot="segmented-control-item"
      tabIndex={ctx?.stop === value ? 0 : -1}
      className={cn(SEGMENT, ctx?.size === "sm" && SEGMENT_SM, className)}
      onClick={(e) => {
        onClick?.(e);
        if (!e.defaultPrevented) ctx?.select(value);
      }}
      {...props}
    />
  );
}

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col gap-3", className)} {...props} />;
}

/**
 * The tabs' second look (UI v2, a drawer's sections): labels on a hairline, the chosen one
 * underlined in the text colour. Give the list and its triggers the same `variant`.
 */
const LINE_TRACK = "flex h-9 w-full items-stretch gap-5 border-b border-sidebar-line";
const LINE_TAB =
  "-mb-px inline-flex items-center gap-1.5 border-b-2 border-transparent text-ui-base font-medium whitespace-nowrap text-text-muted outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:border-text data-[state=active]:text-text [&_svg]:pointer-events-none [&_svg]:size-icon-sm [&_svg]:shrink-0";

type TabsVariant = "segmented" | "underline";

function TabsList({
  className,
  variant = "segmented",
  onFocus,
  ...props
}: React.ComponentProps<typeof TabsPrimitive.List> & { readonly variant?: TabsVariant }) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(variant === "underline" ? LINE_TRACK : TRACK, className)}
      onFocus={(e) => {
        onFocus?.(e);
        enterRovingGroup(e);
      }}
      {...props}
    />
  );
}

function TabsTrigger({
  className,
  variant = "segmented",
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Trigger> & { readonly variant?: TabsVariant }) {
  return (
    <TabsPrimitive.Trigger
      data-slot="tabs-trigger"
      className={cn(variant === "underline" ? LINE_TAB : SEGMENT, className)}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content data-slot="tabs-content" className={cn("min-h-6 rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50", className)} {...props} />;
}

export { SegmentedControl, SegmentedControlItem, Tabs, TabsContent, TabsList, TabsTrigger };
