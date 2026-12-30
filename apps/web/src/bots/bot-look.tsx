import { BOT_HUES, BOT_SHAPES, type BotLook } from "@aftermath/contracts";
import { cn } from "@/lib/utils";
import { BotAvatar } from "./bot-avatar";
import { HUE_NAMES, hueDot } from "./bot-figures";

const RING = "outline-2 outline-offset-2 outline-transparent aria-checked:outline-text focus-visible:outline-tint";

/** The twelve figures and eight colours. */
export function LookPicker({ look, onChange, className }: { readonly look: BotLook; readonly onChange: (look: BotLook) => void; readonly className?: string }) {
  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div role="radiogroup" aria-label="Figure" className="grid w-fit grid-cols-6 gap-3">
        {BOT_SHAPES.map((shape) => (
          <button key={shape} type="button" role="radio" aria-checked={look.shape === shape} aria-label={shape} data-testid={`bot-shape-${shape}`} onClick={() => onChange({ ...look, shape })} className={cn("rounded-lg", RING)}>
            <BotAvatar look={{ ...look, shape }} className="size-7" />
          </button>
        ))}
      </div>
      <div role="radiogroup" aria-label="Colour" className="flex w-fit gap-3.5">
        {BOT_HUES.map((hue) => (
          <button key={hue} type="button" role="radio" aria-checked={look.hue === hue} aria-label={HUE_NAMES[hue]} title={HUE_NAMES[hue]} data-testid={`bot-hue-${hue}`} onClick={() => onChange({ ...look, hue })} style={{ background: hueDot(hue) }} className={cn("size-4.5 rounded-full", RING)} />
        ))}
      </div>
    </div>
  );
}

/** Another one, never the same. */
export const anotherLook = (look: BotLook): BotLook => {
  const other = <A,>(all: ReadonlyArray<A>, not: A): A => {
    const rest = all.filter((x) => x !== not);
    return rest[Math.floor(Math.random() * rest.length)]!;
  };
  return { shape: other(BOT_SHAPES, look.shape), hue: other(BOT_HUES, look.hue) };
};
