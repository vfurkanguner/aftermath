import { CheckIcon } from "lucide-react";
import type { KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { THEMES, setTheme, useTheme } from "./theme";

/** Arrow keys move the choice (and focus) to the previous or next theme, wrapping. */
const STEP: Readonly<Record<string, number>> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

/**
 * Appearance: the colour theme, a radio group of swatch cards. Applies at once, kept per profile.
 * One tab stop (the checked card); the arrow keys move the choice, as a native radio group does.
 */
export function AppearanceSection() {
  const theme = useTheme();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = STEP[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const at = THEMES.findIndex((t) => t.id === theme);
    const next = THEMES[(at + step + THEMES.length) % THEMES.length]!;
    setTheme(next.id);
    e.currentTarget.querySelector<HTMLElement>(`[data-theme-id="${next.id}"]`)?.focus();
  };
  return (
    <section data-testid="settings-appearance" aria-label="Appearance" className="flex flex-col gap-3">
      <h3 className="text-[13px] font-medium text-text">Appearance</h3>
      <div role="radiogroup" aria-label="Theme" onKeyDown={onKeyDown} className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {THEMES.map((t) => {
          const checked = t.id === theme;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={checked}
              tabIndex={checked ? 0 : -1}
              data-theme-id={t.id}
              data-testid={`theme-option-${t.id}`}
              onClick={() => setTheme(t.id)}
              className={cn(
                "flex flex-col gap-2 rounded-xl border bg-surface p-2 text-left outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
                checked ? "border-text" : "border-border hover:border-text-muted",
              )}
            >
              <span
                aria-hidden="true"
                className="relative flex h-14 overflow-hidden rounded-lg border border-black/20"
                style={{ background: t.swatch[0] }}
              >
                <span className="m-2 flex-1 rounded-md" style={{ background: t.swatch[1] }} />
                <span className="absolute bottom-2 left-4 h-1.5 w-8 rounded-full" style={{ background: t.swatch[2] }} />
                {checked ? (
                  <CheckIcon className="absolute top-1.5 right-1.5 size-3.5" style={{ color: t.swatch[2] }} />
                ) : null}
              </span>
              <span className="flex flex-col px-0.5">
                <span className="text-[13px] text-text">{t.label}</span>
                <span className="text-xs text-text-muted">{t.hint}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
