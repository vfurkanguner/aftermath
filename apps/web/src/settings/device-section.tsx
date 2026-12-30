import { type DevicePrefs, SIMSLIM_INSTALL_COMMAND } from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { IS_MAC } from "@/lib/os";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

/** Spec copy (plan 2026-11-30-device-panel, Global Constraints). */
const LABEL = "Let Claude use the device";
const HINT =
  "Claude can see and use the simulator or emulator open in a thread's Device tab: screenshots, taps, typing, buttons, launching apps. Off, the tab still works by hand.";
const UPDATE_FAILED = "Could not save the change. Try again.";
/** Card 2026-12-11: the only trace of Lightweight mode while simslim is not installed. */
export const SIMSLIM_HINT = "Install simslim to run lighter simulators:";

/** Whether the server found simslim (`ListDevices`), asked once; null until it answers. */
const useSimslimInstalled = (): boolean | null => {
  const [installed, setInstalled] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void call((c) => c.ListDevices({})).then((r) => {
      if (live && r.ok) setInstalled(r.value.simslim === true);
    });
    return () => {
      live = false;
    };
  }, []);
  return installed;
};

/** Device: the switch for Claude's device tools (`aftermath-device`). */
export function DeviceSection({ device }: { readonly device: DevicePrefs }) {
  const locked = useLocked("device.claudeUsesDevice");
  const [error, setError] = useState<string | null>(null);
  const simslim = useSimslimInstalled();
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
      {IS_MAC && simslim === false ? (
        <RowNote data-testid="settings-simslim-hint">
          {SIMSLIM_HINT} <code className="select-text font-mono">{SIMSLIM_INSTALL_COMMAND}</code>
        </RowNote>
      ) : null}
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
