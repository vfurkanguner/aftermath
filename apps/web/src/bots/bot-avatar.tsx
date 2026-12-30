import type { BotLook } from "@aftermath/contracts";
import { cn } from "@/lib/utils";
import { BOT_CORNER, BOT_EDGE, BOT_FIGURES, botTones } from "./bot-figures";
import "./bots.css";

/** A bot's figure in its rounded square. Beside its name it says nothing of its own. */
export function BotAvatar({ look, grey = false, className }: { readonly look: BotLook; readonly grey?: boolean; readonly className?: string }) {
  const tones = botTones(look.hue, grey);
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" data-testid="bot-avatar" data-shape={look.shape} data-grey={grey ? "" : undefined} className={cn("size-9 shrink-0", className)}>
      <rect width="100" height="100" rx={BOT_CORNER} fill={tones.dark} />
      {BOT_FIGURES[look.shape].map((p) => (
        <path key={p.d} d={p.d} fill={tones[p.tone]} />
      ))}
      <rect x="1" y="1" width="98" height="98" rx={BOT_CORNER - 1} fill="none" stroke={BOT_EDGE} strokeOpacity=".09" strokeWidth="2" />
    </svg>
  );
}

/** It works: two quarters that turn. */
export function BotWorking({ look, className }: { readonly look: BotLook; readonly className?: string }) {
  const tones = botTones(look.hue);
  return (
    <svg viewBox="0 0 20 20" role="img" aria-label="Working" data-testid="bot-working" className={cn("bot-turn size-3 shrink-0", className)}>
      <path d="M10 10H1A9 9 0 0 1 10 1Z" fill={tones.light} />
      <path d="M10 10H19A9 9 0 0 1 10 19Z" fill={tones.light} />
      <path d="M10 10V4A6 6 0 0 1 16 10Z" fill={tones.mid} />
    </svg>
  );
}

/** It needs its owner: a star, so that it is not told by its colour alone. */
export function NeedsStar({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 20 20" role="img" aria-label="Needs you" className={cn("size-3.5 shrink-0 bot-needs", className)}>
      <path fill="currentColor" d="M10 0l2 3.2 3.6-1.3.1 3.8 3.7.9L17 10l2.4 3.4-3.7.9-.1 3.8L12 16.8 10 20l-2-3.2-3.6 1.3-.1-3.8-3.7-.9L3 10 .6 6.6l3.7-.9.1-3.8L8 3.2z" />
    </svg>
  );
}
