import { KEEP_AWAKE_MODES, type KeepAwakeMode, type PowerPrefs } from "@aftermath/contracts";
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { call } from "@/data/connection";
import { Row, Section } from "./controls";

export const KEEP_AWAKE_LABEL = "Keep the Mac awake";
const LABEL = KEEP_AWAKE_LABEL;
const HINT =
  "So Claude and card runs keep going when you step away. The display may still sleep, and closing the lid on battery still puts the Mac to sleep.";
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
  const update = (keepAwake: KeepAwakeMode): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ power: { keepAwake } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section testId="settings-power" title="Power">
      <Row label={LABEL} hint={HINT}>
        <div className="flex flex-col items-end gap-1">
          <Select value={power.keepAwake} onValueChange={(v) => update(v as KeepAwakeMode)}>
            <SelectTrigger data-testid="keep-awake-mode" aria-label={LABEL} size="sm" className="max-w-[260px] text-xs">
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
          {keepingAwake === undefined ? null : (
            <span data-testid="keep-awake-now" className="text-[11px] text-text-muted">
              {keepingAwake ? "Keeping the Mac awake now" : "Not keeping the Mac awake now"}
            </span>
          )}
        </div>
      </Row>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {error}
        </div>
      )}
    </Section>
  );
}
