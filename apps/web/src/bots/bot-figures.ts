import { BOT_HUES, type BotLook, type BotShape } from "@aftermath/contracts";

/*
 * The bots' figures. Everything is cut from the golden ratio in a square of 100: the margin, the
 * corner and the three sizes each figure is built of, so all twelve read as one family.
 */

const P = (1 + Math.sqrt(5)) / 2;
/** The margin, the figure's side, and that side cut by the ratio again and again. */
const o = 100 / P ** 4;
const F = 100 - 2 * o;
const A = F / P;
const B = A / P;
const C = B / P;
const e = 100 - o;
const R1 = F / 2;
const R2 = A / 2;
const R3 = B / 2;
export const BOT_CORNER = 100 / P ** 3;

/** Light, middle, or the ground showing through. */
export type BotTone = "light" | "mid" | "dark";
export interface FigurePath {
  readonly d: string;
  readonly tone: BotTone;
}

const n = (x: number): string => String(Math.round(x * 100) / 100);
/** A quarter disc from its corner. */
const pie = (x: number, y: number, r: number, sx: 1 | -1, sy: 1 | -1, tone: BotTone): FigurePath => ({
  d: `M${n(x)} ${n(y)}H${n(x + sx * r)}A${n(r)} ${n(r)} 0 0 ${sx * sy > 0 ? 1 : 0} ${n(x)} ${n(y + sy * r)}Z`,
  tone,
});
/** A half disc, round towards `to`. */
const bowl = (x: number, y: number, r: number, tone: BotTone, to: "down" | "up" | "left" | "right" = "down"): FigurePath => ({
  d:
    to === "down" || to === "up"
      ? `M${n(x - r)} ${n(y)}A${n(r)} ${n(r)} 0 0 ${to === "down" ? 0 : 1} ${n(x + r)} ${n(y)}Z`
      : `M${n(x)} ${n(y - r)}A${n(r)} ${n(r)} 0 0 ${to === "right" ? 1 : 0} ${n(x)} ${n(y + r)}Z`,
  tone,
});
const disc = (x: number, y: number, r: number, tone: BotTone): FigurePath => ({ d: `M${n(x - r)} ${n(y)}a${n(r)} ${n(r)} 0 1 0 ${n(2 * r)} 0a${n(r)} ${n(r)} 0 1 0 ${n(-2 * r)} 0Z`, tone });
const box = (x: number, y: number, w: number, h: number, tone: BotTone): FigurePath => ({ d: `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}Z`, tone });
/** A bar with round ends. */
const bar = (x: number, y: number, w: number, h: number, tone: BotTone): FigurePath => ({
  d: `M${n(x + h / 2)} ${n(y)}h${n(w - h)}a${n(h / 2)} ${n(h / 2)} 0 0 1 0 ${n(h)}h${n(h - w)}a${n(h / 2)} ${n(h / 2)} 0 0 1 0 ${n(-h)}Z`,
  tone,
});
/** One of four blades: the first, turned about the middle by quarters. */
const blade = (turn: 0 | 1 | 2 | 3, tone: BotTone): FigurePath => {
  const at = (x: number, y: number): string => {
    let [px, py] = [x - 50, y - 50];
    for (let i = 0; i < turn; i += 1) [px, py] = [-py, px];
    return `${n(px + 50)} ${n(py + 50)}`;
  };
  return { d: `M${at(o + A, o)}L${at(o + A, o + B)}L${at(o, o + B)}A${n(B)} ${n(B)} 0 0 1 ${at(o + B, o)}Z`, tone };
};

const moon = (): ReadonlyArray<FigurePath> => {
  const s = (R1 - R2) / Math.SQRT2;
  const s2 = s + (R2 - R3) / Math.SQRT2;
  return [disc(50, 50, R1, "light"), disc(50 + s, 50 - s, R2, "dark"), disc(50 + s2, 50 - s2, R3, "mid")];
};
const peak = (): ReadonlyArray<FigurePath> => {
  const y = o + F / P;
  const w = A / P;
  return [
    { d: `M50 ${n(o)}L${n(50 + w / 2)} ${n(y)}H${n(50 - w / 2)}Z`, tone: "light" },
    { d: `M${n(50 - w / 2)} ${n(y)}H${n(50 + w / 2)}L${n(50 + A / 2)} ${n(e)}H${n(50 - A / 2)}Z`, tone: "mid" },
  ];
};
const g = o + A;

export const BOT_FIGURES: Readonly<Record<BotShape, ReadonlyArray<FigurePath>>> = {
  bowls: [bowl(50, o, R1, "light"), bowl(50, o + R1, R2, "mid"), bowl(50, o + R1 + R2, R3, "light")],
  arcs: [pie(o, e, F, 1, -1, "mid"), pie(o, e, A, 1, -1, "light"), pie(o, e, B, 1, -1, "dark")],
  blades: [blade(0, "light"), blade(1, "mid"), blade(2, "light"), blade(3, "mid")],
  moon: moon(),
  bubble: [disc(50, 50, R1, "light"), box(o, 50, R1, R1, "light"), disc(50, 50, R2, "dark"), disc(50, 50, R3, "mid")],
  waves: [bowl(o + R2, 50, R2, "light", "up"), bowl(e - R3, 50, R3, "mid")],
  dots: [disc(o + R2, o + R2, R2, "light"), disc(e - R3, e - R3, R3, "mid"), disc(e - R3, o + R3, C / 2, "mid"), disc(o + C / 2, e - C / 2, C / 2, "mid")],
  tiles: [pie(o, o, A, 1, 1, "light"), box(o + A, o, B, A, "mid"), box(o, o + A, A, B, "mid"), disc(e - R3, e - R3, R3, "light")],
  halves: [bowl(o + R1, 50, R1, "light", "left"), bowl(o + R1, 50, R2, "mid", "right"), bowl(o + R1 + R2, 50, R3, "light", "right")],
  peak: peak(),
  wheel: [pie(g, g, A, -1, -1, "light"), pie(g, g, B, 1, 1, "light"), pie(g, g, B, 1, -1, "mid"), pie(g, g, B, -1, 1, "mid")],
  bars: [bar(o, o, F, B, "light"), bar(o, e - B, A, B, "mid"), disc(e - R3, e - R3, C / 2, "light")],
};

/** Three tones of one hue. Off, or without a name yet: grey. */
export const botTones = (hue: BotLook["hue"], grey = false): Readonly<Record<BotTone, string>> =>
  grey ? { dark: "#232325", mid: "#434347", light: "#6c6c72" } : { dark: `oklch(.30 .055 ${hue})`, mid: `oklch(.58 .11 ${hue})`, light: `oklch(.87 .072 ${hue})` };
/** A hue as a choice: brighter than the figure's middle tone. */
export const hueDot = (hue: BotLook["hue"]): string => `oklch(.74 .11 ${hue})`;
export const HUE_NAMES: Readonly<Record<(typeof BOT_HUES)[number], string>> = { 162: "Green", 205: "Teal", 256: "Blue", 296: "Violet", 340: "Pink", 4: "Rose", 52: "Orange", 85: "Gold" };

/** The thin edge of its square. */
export const BOT_EDGE = "#fff";
/** A day of use in the bot's own colour, from nothing (0) to its most (4), with the ink that reads on it. */
export const shadeOfUse = (hue: number, level: number): { readonly background?: string; readonly color?: string } =>
  level === 0 ? {} : { background: `oklch(${[0, 0.36, 0.47, 0.62, 0.84][level]} ${[0, 0.06, 0.09, 0.11, 0.09][level]} ${hue})`, color: level > 2 ? "#0b1a14" : "#fff" };
