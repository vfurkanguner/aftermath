import { KEEP_AWAKE_MODES, type KeepAwakeMode, type PowerPrefs } from "@aftermath/contracts";
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

export const KEEP_AWAKE_LABEL = "Keep the Mac awake";
const LABEL = KEEP_AWAKE_LABEL;
const HINT =
  "So Claude and card runs keep going when you step away. The display stays on too (no screen saver), and closing the lid on battery still puts the Mac to sleep.";
/** What closing the lid does whatever the mode (macOS does not let an app stop it). */
export const KEEP_AWAKE_LID_NOTE = "Closing the lid on battery still puts the Mac to sleep.";
export const KEEP_AWAKE_MODE_LABEL: Readonly<Record<KeepAwakeMode, string>> = {
  "while-working": "While Claude is working",
  always: "Always, while Aftermath is open",
  off: "Never",
};
const UPDATE_FAILED = "Could not save the change. Try again.";

/** Power: when the Mac is kept from idle-sleeping (the server decides; the desktop holds it). */
export function PowerSection({ power, keepingAwake }: { readonly power: PowerPrefs; readonly keepingAwake: boolean | undefined }) {
  const [error, setError] = useState<string | null>(null);
  const locked = useLocked("power.keepAwake");
  const update = (keepAwake: KeepAwakeMode): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ power: { keepAwake } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="settings-power" title="Power">
      {/* UI v2: one row; its line says what the Mac is doing right now (the long note while unknown). */}
      <SettingRow
        label={<ManagedLabel setting="power.keepAwake">{LABEL}</ManagedLabel>}
        hint={
          keepingAwake === undefined ? (
            HINT
          ) : (
            <span data-testid="keep-awake-now" data-awake={keepingAwake ? "true" : "false"}>
              {keepingAwake ? "Keeping the Mac awake now" : "Not keeping the Mac awake now"}
            </span>
          )
        }
      >
        <Select disabled={locked} value={power.keepAwake} onValueChange={(v) => update(v as KeepAwakeMode)}>
          <SelectTrigger data-testid="keep-awake-mode" aria-label={LABEL} size="sm" className="w-64 shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {KEEP_AWAKE_MODES.map((m) => (
              <SelectItem key={m} value={m} data-testid={`keep-awake-${m}`}>
                {KEEP_AWAKE_MODE_LABEL[m]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
