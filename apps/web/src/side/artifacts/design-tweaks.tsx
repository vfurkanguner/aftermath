import { type DesignTweak, tweakValue } from "@aftermath/contracts";
import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";

/*
 * Tweaks: the controls an agent gave the design (its accent, its radius, its density). A value set
 * here shows in every screen at once and is stored with the design; no agent runs.
 */

const SEGMENTS_MAX = 3;
/** What a colour input takes: six digits. */
const sixDigits = (color: string): string => (/^#[0-9a-f]{3,4}$/i.test(color) ? `#${[...color.slice(1, 4)].map((c) => c + c).join("")}` : color.slice(0, 7));

function TweakControl({ tweak, disabled, onSet }: { tweak: DesignTweak; disabled: boolean; onSet: (value: string, done: boolean) => void }) {
  const id = useId();
  const set = (raw: string, done: boolean): void => {
    const value = tweakValue(tweak, raw);
    if (value !== null && value !== tweak.value) onSet(value, done);
  };
  const label = (
    <label htmlFor={id} className="min-w-0 flex-1 truncate text-ui-base text-text" title={tweak.label}>
      {tweak.label}
    </label>
  );
  if (tweak.kind === "toggle") {
    return (
      <div className="flex h-8 items-center gap-3">
        {label}
        <Switch id={id} size="sm" disabled={disabled} checked={tweak.value === "on"} onCheckedChange={(on) => set(on ? "on" : "off", true)} />
      </div>
    );
  }
  if (tweak.kind === "color") {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex h-8 items-center gap-2">
          {label}
          <input id={id} type="color" disabled={disabled} value={sixDigits(tweak.value)} onChange={(e) => set(e.target.value, false)} className="size-6 shrink-0 cursor-pointer appearance-none overflow-hidden rounded-md border border-border bg-transparent p-0 [&::-webkit-color-swatch]:border-0 [&::-webkit-color-swatch-wrapper]:p-0" />
          <Input key={tweak.value} aria-label={`${tweak.label}, as text`} disabled={disabled} defaultValue={tweak.value} onBlur={(e) => set(e.target.value, true)} onKeyDown={(e) => e.key === "Enter" && set(e.currentTarget.value, true)} className="h-7 w-22 px-2 font-mono text-ui-sm" />
        </div>
        {tweak.options === undefined || tweak.options.length === 0 ? null : (
          <div role="group" aria-label={`${tweak.label} swatches`} className="flex flex-wrap gap-1.5">
            {tweak.options.map((c) => (
              <button key={c} type="button" disabled={disabled} aria-label={c} aria-pressed={c === tweak.value} data-testid="design-tweak-swatch" onClick={() => set(c, true)} className="size-6 rounded-full border border-border outline-none focus-visible:ring-2 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-tint" style={{ backgroundColor: c }} />
            ))}
          </div>
        )}
      </div>
    );
  }
  if (tweak.kind === "number") {
    const ranged = tweak.min !== undefined && tweak.max !== undefined;
    return (
      <div className="flex flex-col gap-1">
        <div className="flex h-8 items-center gap-2">
          {label}
          <Input
            key={tweak.value}
            aria-label={ranged ? `${tweak.label}, as a number` : undefined}
            id={ranged ? undefined : id}
            inputMode="decimal"
            disabled={disabled}
            defaultValue={tweak.value}
            onBlur={(e) => set(e.target.value, true)}
            onKeyDown={(e) => e.key === "Enter" && set(e.currentTarget.value, true)}
            className="h-7 w-16 px-2 text-right text-ui-sm tabular-nums"
          />
          <span className="w-5 text-ui-sm text-text-muted">{tweak.unit}</span>
        </div>
        {ranged ? <input id={id} type="range" disabled={disabled} min={tweak.min} max={tweak.max} step={tweak.step ?? 1} value={tweak.value} onChange={(e) => set(e.target.value, false)} className="h-5 w-full accent-text" /> : null}
      </div>
    );
  }
  const options = tweak.options ?? [];
  return (
    <div className="flex flex-col gap-1.5">
      <span id={id} className="text-ui-base text-text">
        {tweak.label}
      </span>
      {options.length <= SEGMENTS_MAX ? (
        <SegmentedControl size="sm" aria-labelledby={id} value={tweak.value} onValueChange={(v) => set(v, true)} className="w-full">
          {options.map((o) => (
            <SegmentedControlItem key={o} value={o} disabled={disabled} className="min-w-0 truncate capitalize">
              {o}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
      ) : (
        <Select value={tweak.value} disabled={disabled} onValueChange={(v) => set(v, true)}>
          <SelectTrigger aria-labelledby={id} size="sm" className="w-full capitalize">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {options.map((o) => (
              <SelectItem key={o} value={o} className="capitalize">
                {o}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
    </div>
  );
}

export function TweaksPanel({ tweaks, disabled, onSet, onReset, onClose }: { tweaks: readonly DesignTweak[]; disabled: boolean; /** `done`: not in the middle of a drag. */ onSet: (id: string, value: string, done: boolean) => void; onReset: () => void; onClose: () => void }) {
  const changed = tweaks.some((t) => t.value !== t.initial);
  return (
    <section data-testid="design-tweaks" aria-label="Tweaks" className="absolute right-3 bottom-16 flex max-h-3/4 w-68 max-w-9/10 cursor-auto flex-col rounded-xl border border-menu-border bg-menu-bg shadow-menu">
      <header className="flex h-10 shrink-0 items-center gap-1 pr-1.5 pl-3">
        <h2 className="flex-1 text-ui-base font-medium text-text">Tweaks</h2>
        {changed && !disabled ? (
          <Button type="button" variant="ghost" size="xs" data-testid="design-tweaks-reset" onClick={onReset}>
            Reset
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="icon-xs" aria-label="Close Tweaks" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-3 pb-3">
        {tweaks.length === 0 ? (
          <p className="text-ui-sm text-text-muted">This design has none yet. Ask the agent for what you want to try, such as the accent colour, the corner radius or dark mode.</p>
        ) : (
          tweaks.map((t) => (
            <div key={t.id} data-testid="design-tweak" data-tweak={t.id} data-value={t.value}>
              <TweakControl tweak={t} disabled={disabled} onSet={(value, done) => onSet(t.id, value, done)} />
            </div>
          ))
        )}
      </div>
    </section>
  );
}
