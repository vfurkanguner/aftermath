import * as React from "react";
import { RadioGroup as RadioGroupPrimitive, Tabs as TabsPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

/*
 * Two looks of one control: a row of options on a sunken track, the chosen one raised.
 *
 * SegmentedControl: pick one value (a view mode, a filter). A radio group: the arrows move and
 * choose, Tab leaves the group. Tabs: switch between panels of content (`TabsContent`); the arrows
 * move and show. Use Tabs only when each option owns a panel.
 */

const TRACK = "inline-flex h-8 w-fit items-center gap-0.5 rounded-lg bg-surface-2 p-0.5";
const SEGMENT =
  "inline-flex h-7 min-w-12 flex-1 items-center justify-center gap-1.5 rounded-md px-3 text-ui-base font-medium whitespace-nowrap text-text-muted outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-control data-[state=active]:text-text data-[state=active]:shadow-control data-[state=checked]:bg-control data-[state=checked]:text-text data-[state=checked]:shadow-control [&_svg]:pointer-events-none [&_svg]:size-icon-sm [&_svg]:shrink-0";

function SegmentedControl({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      data-slot="segmented-control"
      orientation="horizontal"
      loop
      className={cn(TRACK, className)}
      {...props}
    />
  );
}

function SegmentedControlItem({ className, ...props }: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return <RadioGroupPrimitive.Item data-slot="segmented-control-item" className={cn(SEGMENT, className)} {...props} />;
}

function Tabs({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Root>) {
  return <TabsPrimitive.Root data-slot="tabs" className={cn("flex flex-col gap-3", className)} {...props} />;
}

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return <TabsPrimitive.List data-slot="tabs-list" className={cn(TRACK, className)} {...props} />;
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return <TabsPrimitive.Trigger data-slot="tabs-trigger" className={cn(SEGMENT, className)} {...props} />;
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return <TabsPrimitive.Content data-slot="tabs-content" className={cn("outline-none", className)} {...props} />;
}

export { SegmentedControl, SegmentedControlItem, Tabs, TabsContent, TabsList, TabsTrigger };
