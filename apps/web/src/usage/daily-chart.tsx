import type { UsageSummary } from "@aftermath/contracts";
import { type KeyboardEvent, type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { costText, totalTokens } from "./breakdown-list";
import { formatCost, formatCostExact, formatDay, formatTokens, formatTokensExact } from "./format";

/*
 * The daily bars: hand-rolled SVG (ruling 6), no chart library. One pointer listener on the SVG
 * maps x to a day; the keyboard moves a focused day; a hidden table carries every number.
 */

export type ChartMetric = "cost" | "tokens";
type Day = UsageSummary["daily"][number];

const HEIGHT = 180;
/** Room for the y tick labels on the left and the x labels below. */
const PAD_LEFT = 44;
const PAD_RIGHT = 4;
const PAD_TOP = 8;
const PAD_BOTTOM = 22;
/** The part of each day's band a bar covers. */
const BAR_FILL = 0.7;
const BAR_RADIUS = 2;
/** A zero day still draws a stub this tall, so the day stays visible. */
const MIN_BAR_PX = 1;
const GRID_LINES = 3;
/** Gridlines are dashed, as in the design. */
const GRID_DASH = "3 3";
const NICE_STEPS = [1, 2, 2.5, 5, 10] as const;
const HALF_STEP = 2.5;
/**
 * Below these steps a 2.5 multiple has more decimals than its label shows (a cent, a token), so
 * the tick would round away from its gridline: 2.5 is skipped there.
 */
const HALF_STEP_MIN: Readonly<Record<ChartMetric, number>> = { cost: 0.1, tokens: 10 };
/** Today's non-colour cue: a short mark under its bar. */
const TODAY_MARK_PX = 2;
const TODAY_MARK_GAP_PX = 2;
/** The smallest tick step per metric: a cent, a token. */
const MIN_STEP: Readonly<Record<ChartMetric, number>> = { cost: 0.01, tokens: 1 };
/** Before the first measurement. */
const DEFAULT_WIDTH = 600;
const TOOLTIP_WIDTH = 168;

const valueOf = (d: Day, metric: ChartMetric): number =>
  metric === "cost" ? (d.totals.costUsd ?? 0) : totalTokens(d.totals);

/** The tick step: 1, 2, 2.5 or 5 × 10ⁿ, so three steps cover `max`. */
const niceStep = (max: number, metric: ChartMetric): number => {
  const raw = max / GRID_LINES;
  if (!(raw > 0)) return MIN_STEP[metric];
  const pow = 10 ** Math.floor(Math.log10(raw));
  const step =
    (NICE_STEPS.find((s) => s * pow >= raw && (s !== HALF_STEP || s * pow >= HALF_STEP_MIN[metric])) ?? 10) * pow;
  return Math.max(step, MIN_STEP[metric]);
};

const tickText = (v: number, metric: ChartMetric): string =>
  metric === "cost" ? formatCost(v) : formatTokens(v);

/**
 * The last day's x label. On cost it reads as the tiles do (costText): unknown or "≥" partial,
 * never a 0 standing in for an unknown cost.
 */
export const todayLabel = (d: Day, metric: ChartMetric): string =>
  `Today · ${metric === "cost" ? costText(d.totals) : tickText(totalTokens(d.totals), metric)}`;

/** X labels on the first day, the middle one and the last ("Today · $41.80"), as in the design. */
const showXLabel = (i: number, last: number): boolean => i === 0 || i === last || i === Math.floor(last / 2);

/** Recorded cost and partial flag, for the bar's data attributes. */
const costAttr = (d: Day): string => (d.totals.costUsd === null ? "null" : String(d.totals.costUsd));

export function DailyChart({
  daily,
  metric,
}: {
  readonly daily: UsageSummary["daily"];
  readonly metric: ChartMetric;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(DEFAULT_WIDTH);
  const [hover, setHover] = useState<number | null>(null);
  const [focus, setFocus] = useState<number | null>(null);
  const [grown, setGrown] = useState(false);

  useLayoutEffect(() => {
    const el = wrapRef.current;
    if (el === null) return;
    // Forces the first layout, so the bars' collapsed start is what the transition grows from.
    if (el.clientWidth > 0) setWidth(el.clientWidth);
    setGrown(true);
    const ro = new ResizeObserver(() => {
      // A hidden (detached) panel measures 0: keep the last width.
      if (el.isConnected && el.clientWidth > 0) setWidth(el.clientWidth);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const last = daily.length - 1;
  const plotW = Math.max(1, width - PAD_LEFT - PAD_RIGHT);
  const plotH = HEIGHT - PAD_TOP - PAD_BOTTOM;
  const band = plotW / Math.max(1, daily.length);
  const barW = band * BAR_FILL;
  const max = daily.reduce((m, d) => Math.max(m, valueOf(d, metric)), 0);
  const step = niceStep(max, metric);
  const top = step * GRID_LINES;
  const baseY = PAD_TOP + plotH;
  const active = hover ?? focus;

  const onPointerMove = (e: PointerEvent<SVGSVGElement>): void => {
    const x = e.clientX - e.currentTarget.getBoundingClientRect().left - PAD_LEFT;
    const i = Math.floor(x / band);
    setHover(i >= 0 && i <= last ? i : null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    let next: number | null | undefined;
    if (e.key === "ArrowLeft") next = Math.max(0, (focus ?? last + 1) - 1);
    else if (e.key === "ArrowRight") next = Math.min(last, (focus ?? -1) + 1);
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = last;
    else if (e.key === "Escape") next = null;
    if (next === undefined) return;
    e.preventDefault();
    setFocus(next);
  };

  const shown = active === null ? undefined : daily[active];
  const tipLeft =
    active === null
      ? 0
      : Math.max(0, Math.min(PAD_LEFT + band * (active + 0.5) - TOOLTIP_WIDTH / 2, width - TOOLTIP_WIDTH));

  return (
    <div
      ref={wrapRef}
      role="group"
      aria-label="Daily usage, last 30 days"
      tabIndex={0}
      onKeyDown={onKeyDown}
      onBlur={() => setFocus(null)}
      className="relative w-full rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <svg
        aria-hidden
        width={width}
        height={HEIGHT}
        viewBox={`0 0 ${width} ${HEIGHT}`}
        onPointerMove={onPointerMove}
        onPointerLeave={() => setHover(null)}
        className="block"
      >
        {/* The baseline and three steps above it, dashed (UI v2). */}
        {Array.from({ length: GRID_LINES + 1 }, (_, k) => {
          const v = step * k;
          const y = baseY - (v / top) * plotH;
          return (
            <g key={k}>
              <line x1={PAD_LEFT} x2={width - PAD_RIGHT} y1={y} y2={y} strokeDasharray={GRID_DASH} className="stroke-chart-grid" />
              <text
                x={PAD_LEFT - 8}
                y={y}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-text-muted font-mono text-ui-xs tabular-nums"
              >
                {tickText(v, metric)}
              </text>
            </g>
          );
        })}
        {daily.map((d, i) => {
          const v = valueOf(d, metric);
          const h = Math.max(MIN_BAR_PX, (v / top) * plotH);
          const on = i === active || i === last;
          return (
            <rect
              key={d.day}
              data-testid="usage-chart-bar"
              data-day={d.day}
              data-cost={costAttr(d)}
              data-cost-partial={d.totals.costUsd !== null && d.totals.unknownCostTurns > 0 ? "true" : undefined}
              data-tokens={totalTokens(d.totals)}
              data-active={i === active ? "true" : undefined}
              x={PAD_LEFT + i * band + (band - barW) / 2}
              y={baseY - h}
              width={barW}
              height={h}
              rx={Math.min(BAR_RADIUS, barW / 2)}
              style={grown ? undefined : { transform: "scaleY(0)" }}
              className={cn(
                "origin-bottom [transform-box:fill-box] transition-transform duration-150 motion-reduce:transition-none",
                on ? "fill-chart-bar-active" : "fill-chart-bar",
              )}
            />
          );
        })}
        <rect
          data-testid="usage-chart-today"
          aria-hidden
          x={PAD_LEFT + last * band + (band - barW) / 2}
          y={baseY + TODAY_MARK_GAP_PX}
          width={barW}
          height={TODAY_MARK_PX}
          className="fill-chart-bar-active"
        />
        {daily.map((d, i) =>
          showXLabel(i, last) ? (
            <text
              key={d.day}
              x={PAD_LEFT + band * (i + 0.5)}
              y={HEIGHT - 6}
              textAnchor={i === 0 ? "start" : i === last ? "end" : "middle"}
              className={cn("font-mono text-ui-xs", i === last ? "fill-text" : "fill-text-muted")}
            >
              {i === last ? todayLabel(d, metric) : formatDay(d.day)}
            </text>
          ) : null,
        )}
      </svg>
      {shown !== undefined ? (
        <div
          data-testid="usage-chart-tooltip"
          className="pointer-events-none absolute top-0 flex flex-col gap-0.5 rounded-md border border-border bg-surface-2 px-2.5 py-1.5 text-xs text-text-muted shadow-lg"
          style={{ left: tipLeft, width: Math.min(TOOLTIP_WIDTH, width) }}
        >
          <span className="text-text">{formatDay(shown.day)}</span>
          <span className="tabular-nums">{costText(shown.totals)}</span>
          <span className="tabular-nums">{`${formatTokensExact(totalTokens(shown.totals))} tokens`}</span>
          <span className="tabular-nums">{`${shown.totals.turns} turns`}</span>
        </div>
      ) : null}
      <span className="sr-only" aria-live="polite">
        {focus !== null && daily[focus] !== undefined
          ? `${formatDay(daily[focus].day)}: ${costText(daily[focus].totals)}, ${formatTokensExact(
              totalTokens(daily[focus].totals),
            )} tokens, ${daily[focus].totals.turns} turns`
          : ""}
      </span>
      <table data-testid="usage-chart-table" className="sr-only">
        <caption>Daily usage, last 30 days</caption>
        <thead>
          <tr>
            <th scope="col">Day</th>
            <th scope="col">Cost</th>
            <th scope="col">Tokens</th>
            <th scope="col">Turns</th>
          </tr>
        </thead>
        <tbody>
          {daily.map((d) => (
            <tr key={d.day} data-day={d.day}>
              <th scope="row">{formatDay(d.day)}</th>
              <td>
                {d.totals.costUsd !== null && d.totals.unknownCostTurns > 0
                  ? `≥ ${formatCostExact(d.totals.costUsd)}`
                  : formatCostExact(d.totals.costUsd)}
              </td>
              <td>{formatTokensExact(totalTokens(d.totals))}</td>
              <td>{d.totals.turns}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
