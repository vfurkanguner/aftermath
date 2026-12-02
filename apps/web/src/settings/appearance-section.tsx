import { CheckIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { THEMES, setTheme, useTheme } from "./theme";

/** Appearance: the colour theme, a radio group of swatch cards. Applies at once, kept per profile. */
export function AppearanceSection() {
  const theme = useTheme();
  return (
    <section data-testid="settings-appearance" aria-label="Appearance" className="flex flex-col gap-3">
      <h3 className="text-[13px] font-medium text-text">Appearance</h3>
      <div role="radiogroup" aria-label="Theme" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {THEMES.map((t) => {
          const checked = t.id === theme;
          return (
            <button
              key={t.id}
              type="button"
              role="radio"
              aria-checked={checked}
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
