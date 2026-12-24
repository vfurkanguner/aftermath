import { type AgentModel, effortLabel } from "@aftermath/contracts";
import { type CSSProperties, type KeyboardEvent, type PointerEvent, useRef } from "react";
import { cn } from "@/lib/utils";
import "./effort-slider.css";

/*
 * How hard the model thinks (AFT-642): a slider over the levels it takes, lowest first, with the
 * level's name under each stop. The sky in the filled part grows with it. It applies from the next
 * turn.
 */

/** The sky, drawn once: where each star sits (% of the fill), its size and how late it twinkles. */
const STARS = Array.from({ length: 36 }, (_, i) => {
  const at = (n: number): number => ((i + 1) * n) % 1;
  return { left: Math.sqrt(at(0.618)) * 100, top: 12 + at(0.414) * 74, size: 1.5 + Math.floor(at(0.732) * 4) / 2, delay: -at(0.271) * 2.6 };
});
const SPARKS = [
  { left: 38, top: 22, delay: -0.4 },
  { left: 61, top: 58, delay: -1.3 },
  { left: 80, top: 16, delay: -2.1 },
];

const share = (i: number, count: number): number => (count < 2 ? 0 : i / (count - 1));

export function EffortSlider({ model, effort, onChange }: { readonly model: AgentModel; readonly effort: string | null; readonly onChange: (effort: string) => void }) {
  const efforts = model.efforts ?? [];
  const track = useRef<HTMLDivElement>(null);
  const last = efforts.length - 1;
  const at = Math.max(0, efforts.indexOf(effort ?? ""));
  const set = (i: number): void => {
    const next = efforts[Math.min(last, Math.max(0, i))];
    if (next !== undefined && next !== effort) onChange(next);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    const to = { ArrowRight: at + 1, ArrowUp: at + 1, ArrowLeft: at - 1, ArrowDown: at - 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    set(to);
  };
  const toPointer = (e: PointerEvent): void => {
    const box = track.current!.getBoundingClientRect();
    set(Math.round(((e.clientX - box.left - 16) / (box.width - 32)) * last));
  };
  return (
    <div data-testid="effort-control">
      <div className="flex items-baseline text-ui-base font-medium text-text">
        Effort
        <span className="ml-auto font-normal text-text-muted">Higher thinks longer and uses more</span>
      </div>
      <div
        ref={track}
        role="slider"
        tabIndex={0}
        aria-label="Effort"
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={at}
        aria-valuetext={effortLabel(efforts[at] ?? "")}
        data-testid="effort-slider"
        className="effort-track mt-3"
        style={{ "--effort-at": share(at, efforts.length) } as CSSProperties}
        onKeyDown={onKeyDown}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          toPointer(e);
        }}
        onPointerMove={(e) => {
          if (e.currentTarget.hasPointerCapture(e.pointerId)) toPointer(e);
        }}
      >
        <div aria-hidden="true" className="effort-fill">
          <div className="effort-sky">
            {STARS.map((s, i) => (
              <i key={i} style={{ left: `${s.left}%`, top: `${s.top}%`, width: s.size, height: s.size, animationDelay: `${s.delay}s`, "--effort-o": 0.3 + s.left / 145 } as CSSProperties} />
            ))}
            {SPARKS.map((s) => (
              <svg key={s.left} viewBox="0 0 10 10" style={{ left: `${s.left}%`, top: `${s.top}%`, animationDelay: `${s.delay}s` }}>
                <path d="M5 0C5.4 3.4 6.6 4.6 10 5 6.6 5.4 5.4 6.6 5 10 4.6 6.6 3.4 5.4 0 5 3.4 4.6 4.6 3.4 5 0Z" fill="currentColor" />
              </svg>
            ))}
          </div>
        </div>
        {efforts.map((e, i) => (i <= at ? null : <span key={e} aria-hidden="true" className="effort-stop" style={{ "--effort-stop": share(i, efforts.length) } as CSSProperties} />))}
        <span aria-hidden="true" className="effort-thumb" />
      </div>
      <div className="relative mt-2 h-4">
        {efforts.map((e, i) => (
          <button
            key={e}
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            data-testid="effort-option"
            data-effort={e}
            data-checked={i === at ? "true" : undefined}
            data-default={e === model.defaultEffort ? "true" : undefined}
            title={e === model.defaultEffort ? `${effortLabel(e)} (default)` : effortLabel(e)}
            className={cn("effort-label absolute text-ui-base leading-4 whitespace-nowrap", i === at ? "font-semibold text-text" : "text-text-muted hover:text-text")}
            style={{ "--effort-stop": share(i, efforts.length) } as CSSProperties}
            data-end={i === 0 ? "start" : i === last ? "end" : undefined}
            onClick={() => set(i)}
          >
            {effortLabel(e)}
          </button>
        ))}
      </div>
    </div>
  );
}
