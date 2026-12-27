import type { DesignTweak, GrantedScreen } from "@aftermath/contracts";
import { useState } from "react";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ScreenPicture } from "./preview";

/* The screens of a design as pictures to tick, all of them at first: what is handed off or saved. */

const PICTURE_WIDTH = 116;
const PICTURE_HEIGHT = 140;

export interface PickedScreens {
  readonly chosen: readonly GrantedScreen[];
  readonly left: ReadonlySet<string>;
  readonly toggle: (id: string) => void;
}
export const usePickedScreens = (screens: readonly GrantedScreen[]): PickedScreens => {
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string): void =>
    setLeft((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  return { chosen: screens.filter((s) => !left.has(s.id)), left, toggle };
};

export function ScreenPicker({ screens, tweaks, picked }: { screens: readonly GrantedScreen[]; tweaks: readonly DesignTweak[]; picked: PickedScreens }) {
  return (
    <div role="group" aria-label="Screens" className="-mx-1 flex shrink-0 gap-4 overflow-x-auto px-1 pt-1 pb-4">
      {screens.map((s) => {
        const on = !picked.left.has(s.id);
        return (
          <button key={s.id} type="button" role="checkbox" aria-checked={on} aria-label={s.name} data-testid="pick-screen" data-screen={s.id} onClick={() => picked.toggle(s.id)} className="flex shrink-0 flex-col gap-2 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className={cn("relative block overflow-hidden rounded-lg border-2", on ? "border-text" : "border-border opacity-50")} style={{ width: PICTURE_WIDTH, height: PICTURE_HEIGHT }}>
              <ScreenPicture screen={s} tweaks={tweaks} scale={PICTURE_WIDTH / s.width} />
              {on ? (
                <span className="absolute top-2 right-2 flex size-5 items-center justify-center rounded-full bg-neutral-900 text-white">
                  <Icon name="check" size="sm" aria-hidden />
                </span>
              ) : null}
            </span>
            <span className={cn("truncate text-ui-sm", on ? "text-text" : "text-text-muted")} style={{ maxWidth: PICTURE_WIDTH }}>
              {s.name}
            </span>
          </button>
        );
      })}
    </div>
  );
}
