import { HUE_TEXT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import type { IconName } from "@/components/ui/icon-names";
import { cn } from "@/lib/utils";
import type { PartSegment } from "./segments";
import { stepIcon } from "./step-line";
import { WORK_HUE } from "./step-row";

/** One of a kind, and several. */
const KIND_NAME: Partial<Record<IconName, readonly [string, string]>> = {
  terminal: ["command", "commands"],
  fileText: ["file read", "files read"],
  edit: ["edit", "edits"],
  search: ["search", "searches"],
  web: ["web page", "web pages"],
  mcp: ["connector call", "connector calls"],
  skills: ["skill", "skills"],
};

/** How many calls of each kind, the most first; a kind with no colour of its own is left out. */
export const workCounts = (segments: readonly PartSegment[]): readonly { readonly icon: IconName; readonly count: number }[] => {
  const counts = new Map<IconName, number>();
  for (const s of segments) {
    for (const part of s.kind === "batch" ? s.parts : [s.part]) {
      if (part.kind !== "tool") continue;
      const icon = stepIcon(part.name);
      if (KIND_NAME[icon] !== undefined) counts.set(icon, (counts.get(icon) ?? 0) + 1);
    }
  }
  return [...counts].map(([icon, count]) => ({ icon, count })).sort((a, b) => b.count - a.count);
};

/** What a folded run of steps was made of, at the far end of its line. */
export function WorkCounts({ segments, className }: { segments: readonly PartSegment[]; className?: string }) {
  const counts = workCounts(segments);
  if (counts.length === 0) return null;
  return (
    <span
      role="img"
      data-testid="work-counts"
      aria-label={counts.map(({ icon, count }) => `${count} ${KIND_NAME[icon]![count === 1 ? 0 : 1]}`).join(", ")}
      className={cn("ml-auto flex shrink-0 items-center gap-4.5 pl-4 text-ui-sm text-text-muted tabular-nums @max-sm/panel:hidden", className)}
    >
      {counts.map(({ icon, count }) => (
        <span key={icon} className="flex items-center gap-2">
          <Icon name={icon} size="sm" className={HUE_TEXT[WORK_HUE[icon] ?? "blue"]} />
          {count}
        </span>
      ))}
    </span>
  );
}
