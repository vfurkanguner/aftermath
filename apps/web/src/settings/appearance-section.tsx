import { CheckIcon } from "lucide-react";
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
      <SettingRow label="Font" hint="Menus, chats and settings.">
        <Select value={uiFont} onValueChange={(v) => setUiFont(v as UiFontId)}>
          <SelectTrigger data-testid="font-ui" aria-label="Font" size="sm" className={FONT_TRIGGER_CLASS}>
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
      <SettingRow label="Code font" hint="Code blocks, diffs, branches and paths.">
        <Select value={codeFont} onValueChange={(v) => setCodeFont(v as CodeFontId)}>
          <SelectTrigger data-testid="font-code" aria-label="Code font" size="sm" className={FONT_TRIGGER_CLASS}>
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

/** The theme a key moves to from index `at`, or `undefined` for a key the group ignores. */
const targetOf = (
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
    <div data-testid="settings-appearance" className="flex flex-col gap-6">
      <Section title="Theme" description="Applies at once, and is kept per profile." grouped={false}>
        <div role="radiogroup" aria-label="Theme" onKeyDown={onKeyDown} className="flex flex-col gap-4">
          {SCHEME_GROUPS.map((group) => (
            <div key={group.scheme} role="presentation" className="flex flex-col gap-2">
              <span className="text-ui-xs font-semibold text-text-muted">{group.label}</span>
              <div role="presentation" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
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
                      onClick={() => setTheme(t.id)}
                      className={cn(
                        "flex flex-col gap-2 rounded-xl border bg-surface p-2 text-left outline-none transition-colors duration-(--motion-fast) ease-(--motion-easing) focus-visible:ring-3 focus-visible:ring-ring/50",
                        checked ? "border-tint ring-1 ring-tint" : "border-border hover:border-text-muted",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className="relative flex h-14 overflow-hidden rounded-lg border border-border"
                        style={{ background: t.swatch[0] }}
                      >
                        <span className="m-2 flex-1 rounded-md" style={{ background: t.swatch[1] }} />
                        <span className="absolute bottom-2 left-4 h-1.5 w-8 rounded-full" style={{ background: t.swatch[2] }} />
                        {checked ? (
                          <span className="absolute top-1.5 right-1.5 flex size-4 items-center justify-center rounded-full bg-tint-fill text-tint-foreground">
                            <Icon icon={CheckIcon} size="sm" className="size-3" />
                          </span>
                        ) : null}
                      </span>
                      <span className="flex flex-col px-0.5">
                        <span className="text-ui-base text-text">{t.label}</span>
                        <span className="text-ui-sm text-text-muted">{t.hint}</span>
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
