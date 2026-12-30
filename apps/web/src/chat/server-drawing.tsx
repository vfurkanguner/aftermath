import { type ReactNode, useId } from "react";
import { cn } from "@/lib/utils";

export type ServerLook = "stopped" | "starting" | "running" | "asleep" | "failed";

/* Seen from above at an angle: a unit is a rounded square laid flat, drawn once per pixel of its height. */
const SIDE = 58;
const COS = 0.866;
const CX = 74;
const HEIGHT = 13;
const LOWER = 37;
const LAYERS = Array.from({ length: HEIGHT }, (_, i) => HEIGHT - i);

const flat = (y: number): string => `matrix(${COS} .5 -${COS} .5 ${CX} ${y})`;

function Unit({ y, id, top, lights, blinking, children }: { y: number; id: string; top: string; lights: string; blinking: boolean; children?: ReactNode }) {
  return (
    <>
      {LAYERS.map((h) => (
        <rect key={h} width={SIDE} height={SIDE} rx="13" transform={flat(y + h)} fill={`url(#${id}-side)`} />
      ))}
      <rect width={SIDE} height={SIDE} rx="13" transform={flat(y)} fill={`url(#${id}-${top})`} />
      {children}
      <rect x=".5" y=".5" width={SIDE - 1} height={SIDE - 1} rx="12.5" transform={flat(y)} fill="none" stroke="var(--sv-edge)" />
      {[0, 1, 2].map((i) => (
        <circle
          key={i}
          cx={17 + i * 7}
          cy={HEIGHT / 2 + 0.5}
          r="1.9"
          transform={`matrix(${COS} .5 0 1 ${CX - COS * SIDE} ${y + SIDE / 2})`}
          fill={lights}
          className={blinking ? "am-server-led" : undefined}
          style={blinking ? { animationDelay: `${i * 180}ms` } : undefined}
        />
      ))}
      {[0, 1, 2, 3].map((i) => (
        <rect key={i} x={20 + i * 6} y={HEIGHT / 2 - 2.5} width="2.4" height="6" rx="1.2" transform={`matrix(${COS} -.5 0 1 ${CX} ${y + SIDE})`} fill="var(--sv-vent)" />
      ))}
    </>
  );
}

const CLOUD = "M7.5 18.5a4.5 4.5 0 0 1-.4-8.98A6 6 0 0 1 18.6 11.1 3.75 3.75 0 0 1 18 18.5z";
const MOON = "M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z";
const CROSS = "M7 7l10 10M17 7L7 17";

const GLYPH: Readonly<Record<ServerLook, { readonly path: string; readonly color: string }>> = {
  stopped: { path: CLOUD, color: "var(--sv-glyph)" },
  starting: { path: CLOUD, color: "var(--sv-lit)" },
  running: { path: CLOUD, color: "var(--sv-lit)" },
  asleep: { path: MOON, color: "var(--sv-sleep)" },
  failed: { path: CROSS, color: "var(--color-hue-red)" },
};

/** A small server of two units. Its colour and its motion say how it is. */
export function ServerDrawing({ look, className }: { look: ServerLook; className?: string }) {
  const id = `am-server-${useId().replace(/[^\w-]/g, "")}`;
  const upper = look === "asleep" ? 22 : 17;
  const lit = look === "running" || look === "starting";
  const glyph = GLYPH[look];
  const across = (name: string, from: string, to: string) => (
    <linearGradient id={`${id}-${name}`} x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stopColor={from} />
      <stop offset="1" stopColor={to} />
    </linearGradient>
  );
  return (
    <svg viewBox="2 0 136 120" aria-hidden="true" data-look={look} className={className}>
      <defs>
        {across("off", "var(--sv-top-1)", "var(--sv-top-2)")}
        {across("on", "var(--sv-on-1)", "var(--sv-on-2)")}
        {across("sleep", "var(--sv-sleep-1)", "var(--sv-sleep-2)")}
        <linearGradient id={`${id}-side`} x1="0" y1="1" x2="1" y2="0">
          <stop offset=".4" stopColor="var(--sv-left)" />
          <stop offset=".6" stopColor="var(--sv-right)" />
        </linearGradient>
        <filter id={`${id}-soft`} x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="5" />
        </filter>
      </defs>
      <rect width={SIDE} height={SIDE} rx="13" transform={flat(LOWER + HEIGHT + 6)} filter={`url(#${id}-soft)`} fill="var(--sv-shadow)" />
      <Unit y={LOWER} id={id} top="off" lights={lit ? "var(--sv-ok)" : "var(--sv-led)"} blinking={look === "starting"} />
      <g className={cn(look === "running" && "am-server-float", look === "starting" && "am-server-lift")}>
        <Unit
          y={upper}
          id={id}
          top={look === "running" ? "on" : look === "asleep" ? "sleep" : "off"}
          lights={lit ? "var(--sv-ok)" : look === "failed" ? "var(--color-hue-red)" : "var(--sv-led)"}
          blinking={look === "starting"}
        >
          {look === "starting" ? <rect className="am-server-tint" width={SIDE} height={SIDE} rx="13" transform={flat(upper)} fill={`url(#${id}-on)`} /> : null}
        </Unit>
        <path
          d={glyph.path}
          transform={`translate(${CX} ${upper + SIDE / 2}) scale(1.5 .866) translate(-12 -12.6)`}
          fill="none"
          stroke={glyph.color}
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    </svg>
  );
}
