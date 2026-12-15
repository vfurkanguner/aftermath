import type { KeyboardEvent } from "react";
import { cn } from "@/lib/utils";
import { SettingRow } from "@/components/ui/field";
import { Icon } from "@/components/ui/icon";
import { Section } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  CODE_FONTS,
  type CodeFontId,
  setCodeFont,
  setUiFont,
  UI_FONTS,
  type UiFontId,
  useCodeFont,
  useUiFont,
} from "./fonts";
import { THEMES, getTheme, setTheme, useTheme } from "./theme";

const FONT_TRIGGER_CLASS = "w-48 shrink-0";

/** The interface and code fonts: each option is drawn in its own face, and applies at once. */
function FontRows() {
  const uiFont = useUiFont();
  const codeFont = useCodeFont();
  return (
    <Section title="Fonts">
      <SettingRow label="Font">
        <Select value={uiFont} onValueChange={(v) => setUiFont(v as UiFontId)}>
          <SelectTrigger data-testid="font-ui" aria-label="Font" size="xs" className={FONT_TRIGGER_CLASS}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {UI_FONTS.map((f) => (
              <SelectItem key={f.id} value={f.id} data-testid={`font-ui-${f.id}`} textValue={f.label}>
                <span style={{ fontFamily: f.stack }}>{f.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow label="Code font">
        <Select value={codeFont} onValueChange={(v) => setCodeFont(v as CodeFontId)}>
          <SelectTrigger data-testid="font-code" aria-label="Code font" size="xs" className={FONT_TRIGGER_CLASS}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CODE_FONTS.map((f) => (
              <SelectItem key={f.id} value={f.id} data-testid={`font-code-${f.id}`} textValue={f.label}>
                <span style={{ fontFamily: f.stack }}>{f.label}</span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
    </Section>
  );
}

/** The cards in two rows of their own, dark then light; one radio group, in `THEMES` order. */
const SCHEME_GROUPS = [
  { scheme: "dark", label: "Dark" },
  { scheme: "light", label: "Light" },
] as const;

/** Arrow keys move the choice (and focus) to the previous or next theme, wrapping. */
const STEP: Readonly<Record<string, number>> = {
  ArrowRight: 1,
  ArrowDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
};

/** The theme a key moves to from index `at`, or `undefined` for a key the group ignores (onboarding's picker too). */
export const targetOf = (
  key: string,
  at: number,
): (typeof THEMES)[number] | undefined => {
  if (key === "Home") return THEMES[0];
  if (key === "End") return THEMES[THEMES.length - 1];
  const step = STEP[key];
  return step === undefined
    ? undefined
    : THEMES[(at + step + THEMES.length) % THEMES.length];
};

/**
 * Appearance: the colour theme, a radio group of swatch cards. Applies at once, kept per profile.
 * One tab stop (the checked card); the arrow keys move the choice, as a native radio group does.
 */
export function AppearanceSection() {
  const theme = useTheme();
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // From the store, not this render's value: two keys in one frame still move two steps.
    const next = targetOf(
      e.key,
      THEMES.findIndex((t) => t.id === getTheme()),
    );
    if (next === undefined) return;
    e.preventDefault();
    setTheme(next.id);
    e.currentTarget
      .querySelector<HTMLElement>(`[data-theme-id="${next.id}"]`)
      ?.focus();
  };
  return (
    <div data-testid="settings-appearance" className="flex flex-col gap-7">
      <Section title="Theme" description="Applies at once, and is kept per profile">
        {/* UI v2: dark then light, each theme a small picture of the app in its colours. */}
        <div role="radiogroup" aria-label="Theme" onKeyDown={onKeyDown} className="flex flex-col gap-3 p-4">
          {SCHEME_GROUPS.map((group) => (
            <div key={group.scheme} role="presentation" className="flex flex-col gap-3 not-first:mt-2">
              <span className="text-ui-sm text-text-muted">{group.label}</span>
              <div role="presentation" className="flex flex-wrap gap-4">
                {THEMES.filter((t) => t.scheme === group.scheme).map((t) => {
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
                      title={t.hint}
                      onClick={() => setTheme(t.id)}
                      className="group flex flex-col gap-2 rounded-lg text-left text-ui-sm text-text outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                    >
                      <span
                        aria-hidden="true"
                        className={cn(
                          "relative block h-18 w-28 overflow-hidden rounded-lg transition-shadow duration-(--motion-fast) ease-(--motion-easing)",
                          checked ? "ring-2 ring-text" : "shadow-hairline group-hover:ring-1 group-hover:ring-text-muted",
                        )}
                        style={{ background: t.swatch[0] }}
                      >
                        <span className="absolute top-2 bottom-2 left-2 w-7 rounded-sm" style={{ background: t.swatch[1] }} />
                        <span className="absolute top-3 left-11 h-1.25 w-12 rounded-full opacity-85" style={{ background: t.swatch[2] }} />
                        <span className="absolute top-6 left-11 h-1.25 w-8.5 rounded-full opacity-35" style={{ background: t.swatch[2] }} />
                        <span className="absolute right-2.5 bottom-2.5 left-11 h-4 rounded-sm" style={{ background: t.swatch[1] }} />
                      </span>
                      <span className="flex items-center gap-1.5">
                        {t.label}
                        {checked ? <Icon name="check" size="sm" /> : null}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </Section>
      <FontRows />
    </div>
  );
}
