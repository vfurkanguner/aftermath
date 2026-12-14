import type { DevicePrefs } from "@aftermath/contracts";
import { useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

/** Spec copy (plan 2026-11-30-device-panel, Global Constraints). */
const LABEL = "Let Claude use the device";
const HINT =
  "Claude can see and use the simulator or emulator open in a chat's Device tab: screenshots, taps, typing, buttons, launching apps. Off, the tab still works by hand.";
const UPDATE_FAILED = "Could not save the change. Try again.";

/** Device: the switch for Claude's device tools (`aftermath-device`). */
export function DeviceSection({ device }: { readonly device: DevicePrefs }) {
  const locked = useLocked("device.claudeUsesDevice");
  const [error, setError] = useState<string | null>(null);
  const update = (claudeUsesDevice: boolean): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ device: { claudeUsesDevice } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="settings-device" title="Device">
      <SettingRow label={<ManagedLabel setting="device.claudeUsesDevice">{LABEL}</ManagedLabel>} hint={HINT}>
        <Switch
          disabled={locked}
          data-testid="device-toggle-claude"
          data-checked={device.claudeUsesDevice ? "true" : "false"}
          checked={device.claudeUsesDevice}
          onCheckedChange={update}
        />
      </SettingRow>
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
