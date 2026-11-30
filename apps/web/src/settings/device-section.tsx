import type { DevicePrefs } from "@aftermath/contracts";
import { useState } from "react";
import { call } from "@/data/connection";
import { Row, Section, Switch } from "./controls";

/** Spec copy (plan 2026-11-30-device-panel, Global Constraints). */
const LABEL = "Let Claude use the device";
const HINT =
  "Claude can see and use the simulator or emulator open in a chat's Device tab: screenshots, taps, typing, buttons, launching apps. Off, the tab still works by hand.";
const UPDATE_FAILED = "Could not save the change. Try again.";

/** Device: the switch for Claude's device tools (`aftermath-device`). */
export function DeviceSection({ device }: { readonly device: DevicePrefs }) {
  const [error, setError] = useState<string | null>(null);
  const update = (claudeUsesDevice: boolean): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ device: { claudeUsesDevice } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section testId="settings-device" title="Device">
      <Row label={LABEL} hint={HINT}>
        <Switch testId="device-toggle-claude" label={LABEL} checked={device.claudeUsesDevice} onChange={update} />
      </Row>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {error}
        </div>
      )}
    </Section>
  );
}
