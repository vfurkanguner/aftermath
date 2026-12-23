import type { BackgroundPrefs } from "@aftermath/contracts";
import { useRef, useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

const ROWS: ReadonlyArray<{ readonly key: keyof BackgroundPrefs; readonly testId: string; readonly label: string; readonly hint: string }> = [
  {
    key: "showInMenuBar",
    testId: "background-show-in-menu-bar",
    label: "Show in menu bar",
    hint: "Closing the window leaves Aftermath in the menu bar, with your agents running. Off: it stays in the Dock.",
  },
  {
    key: "keepRunning",
    testId: "background-keep-running",
    label: "Keep running in the background when quit",
    hint: "⌘Q closes the window only. To quit Aftermath and stop your agents, use Quit in the menu bar.",
  },
  {
    key: "openAtLogin",
    testId: "background-open-at-login",
    label: "Open at login",
    hint: "Starts in the menu bar, without a window.",
  },
];
const UPDATE_FAILED = "Could not save the change. Try again.";

/** AFT-657: the menu bar item and running in the background (macOS). */
export function BackgroundSection({ background }: { readonly background: BackgroundPrefs }) {
  const [error, setError] = useState<string | null>(null);
  /** The newest value sent or received, so a second click inside one round trip builds on the first. */
  const latest = useRef(background);
  const seen = useRef(background);
  if (seen.current !== background) {
    seen.current = background;
    latest.current = background;
  }
  const update = (patch: Partial<BackgroundPrefs>): void => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setError(null);
    void call((c) => c.UpdateSettings({ background: next })).then((r) => {
      if (r.ok) return;
      latest.current = seen.current;
      setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="background-section" title="Background">
      {ROWS.map(({ key, testId, label, hint }) => (
        <SettingRow key={key} label={label} hint={hint}>
          <Switch
            data-testid={testId}
            data-checked={background[key] ? "true" : "false"}
            // Quitting keeps the app in the menu bar: without the item there is nowhere to keep it.
            disabled={key === "keepRunning" && !background.showInMenuBar}
            checked={background[key]}
            onCheckedChange={(next) => update({ [key]: next })}
            aria-label={label}
          />
        </SettingRow>
      ))}
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
