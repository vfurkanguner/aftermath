import type { AndroidDevice, DeviceList, IosDevice, SimulatorOptions } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import type { DeviceRef } from "./device-store";
import { Icon } from "@/components/ui/icon";

/*
 * The Device tab's picker: the server's iOS simulators and Android AVDs (`ListDevices`), refreshed
 * while it shows. Choosing one hands its ref back with whether the open will boot it.
 *
 * Task 5b: the iOS simulators are Aftermath's own (its private simctl set, never the owner's
 * Xcode ones), so the picker makes them: "New simulator" picks a device type and an installed
 * runtime (the newest iPhone on the newest runtime preselected), creates it and opens it (which
 * boots it). With no simulator yet the form shows by itself. Each simulator can be deleted, after
 * a confirmation.
 */

export const IOS_HEADING = "iOS Simulators";
export const ANDROID_HEADING = "Android Emulators";
const NO_RUNTIME = "No iOS runtime installed. Add one in Xcode › Settings › Components.";
const EMPTY_ANDROID = "No emulators. Create an AVD in Android Studio.";
const LOADING = "Looking for devices…";
const LIST_FAILED = "Couldn't list devices";
export const NEW_SIMULATOR = "New simulator";
const CREATE = "Create";
const CREATING = "Creating…";
const CANCEL = "Cancel";
const DEVICE_TYPE_LABEL = "Device type";
const RUNTIME_LABEL = "Runtime";
const OPTIONS_LOADING = "Looking for runtimes…";
const CREATE_FAILED = "Couldn't create the simulator";
/** Why a create failed, by the server's reason (fix round 1: each one said). */
const CREATE_FAILED_BY: Record<string, string> = {
  invalid: "That runtime or device type is no longer installed. Pick again.",
  failed: "Xcode's simctl couldn't create it. Try again, or check the runtime in Xcode › Settings › Components.",
  "server-stopping": "Aftermath is quitting. Try again after it restarts.",
};
const OPTIONS_FAILED = "Couldn't list the installed runtimes";
const RETRY = "Try again";
const DELETE = "Delete";
const DELETE_LABEL = "Delete simulator";
const DELETE_ASK = (name: string): string => `Delete "${name}"? Its apps and data go with it.`;
const DELETE_FAILED: Record<string, string> = {
  "in-use": "It's open in a thread. Close it there first.",
  "not-found": "That simulator is already gone.",
  busy: "It's being deleted already.",
};
const DELETE_FAILED_OTHER = "Couldn't delete the simulator";
const IPHONE_FAMILY = "iPhone";
const LIGHTWEIGHT_LABEL = "Lightweight mode";
const LIGHTWEIGHT_HINT =
  "Lightweight mode: turns off background services the simulator doesn't need (Siri, Spotlight, iCloud…), keeping push, universal links, Files recents and StoreKit. Applies the next time Aftermath boots it.";
const LIGHTWEIGHT_FAILED = "Lightweight mode couldn't be applied; it booted normally.";
const LIGHTWEIGHT_OFF_FAILED = "Lightweight mode couldn't be turned off; it booted lightweight still.";
const LIGHTWEIGHT_SAVE_FAILED = "Couldn't save Lightweight mode. Try again.";
const LIGHTWEIGHT_MEMORY_TITLE = "Memory in use (measured by simslim)";
/** How often the list is asked again while the picker shows (states change: boots, shutdowns). */
const REFRESH_MS = 3_000;

const IOS_STATE_LABEL: Record<IosDevice["state"], string> = {
  booted: "Booted",
  booting: "Booting",
  shutdown: "Shut down",
  "shutting-down": "Shutting down",
  unknown: "Unknown",
};
const ANDROID_STATE_LABEL: Record<AndroidDevice["state"], string> = {
  running: "Running",
  booting: "Booting",
  stopped: "Stopped",
};

/** The server's device list, asked on mount and every few seconds; `null` until the first answer. */
export const useDeviceList = (): { list: DeviceList | null; failed: boolean; refresh: () => void } => {
  const [list, setList] = useState<DeviceList | null>(null);
  const [failed, setFailed] = useState(false);
  const askRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let asking = false;
    const ask = (): void => {
      if (asking) return;
      asking = true;
      if (timer !== null) clearTimeout(timer);
      timer = null;
      void call((c) => c.ListDevices({})).then((r) => {
        asking = false;
        if (!live) return;
        if (r.ok) {
          setList(r.value);
          setFailed(false);
        } else setFailed(true);
        timer = setTimeout(ask, REFRESH_MS);
      });
    };
    askRef.current = ask;
    ask();
    return () => {
      live = false;
      askRef.current = () => undefined;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
  const refresh = useCallback(() => askRef.current(), []);
  return { list, failed, refresh };
};

const reasonOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "reason" in error ? String((error as { reason: unknown }).reason) : "";

function Row({
  device,
  detail,
  state,
  stateLabel,
  onChoose,
  onDelete,
  trailing,
}: {
  device: DeviceRef;
  detail: string;
  state: string;
  stateLabel: string;
  onChoose: () => void;
  onDelete?: (() => void) | undefined;
  /** Controls after the row's button (an iOS simulator's Lightweight switch). */
  trailing?: ReactNode;
}) {
  return (
    <li className="flex items-center gap-1">
      <button
        type="button"
        data-testid="device-row"
        data-platform={device.platform}
        data-id={device.id}
        data-state={state}
        onClick={onChoose}
        className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-text outline-none hover:bg-sidebar focus-visible:ring-1 focus-visible:ring-border"
      >
        <Icon name="phone" size="sm" className="shrink-0 text-text-muted" aria-hidden />
        <span className="min-w-0 flex-1 truncate">{device.name}</span>
        <span className="shrink-0 text-text-muted">{detail}</span>
        <span
          className={cn(
            "shrink-0",
            state === "booted" || state === "running" ? "text-text" : "text-text-muted",
          )}
        >
          {stateLabel}
        </span>
      </button>
      {trailing}
      {onDelete !== undefined ? (
        <Button data-testid="device-delete" data-id={device.id} variant="ghost" size="icon-xs" aria-label={DELETE_LABEL} title={DELETE_LABEL} onClick={onDelete}>
          <Icon name="delete" size="auto" aria-hidden />
        </Button>
      ) : null}
    </li>
  );
}

function Section({ heading, empty, children }: { heading: string; empty: string | null; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1">
      <h3 className="px-2 text-xs font-medium text-text-muted">{heading}</h3>
      {empty !== null ? <p className="px-2 text-xs text-text-muted">{empty}</p> : <ul className="flex flex-col">{children}</ul>}
    </section>
  );
}

/** The device type to keep (or pick) when the runtime changes: the same, else its newest iPhone. */
const typeFor = (options: SimulatorOptions, runtime: string, current: string): string => {
  const types = options.runtimes.find((r) => r.identifier === runtime)?.deviceTypes ?? [];
  if (types.some((t) => t.identifier === current)) return current;
  return (types.find((t) => t.family === IPHONE_FAMILY) ?? types[0])?.identifier ?? "";
};

/** "New simulator": a device type and an installed runtime; creates it in Aftermath's set. */
function NewSimulator({ onCreated, onCancel }: { onCreated: (device: IosDevice) => void; onCancel?: (() => void) | undefined }) {
  const [options, setOptions] = useState<SimulatorOptions | null>(null);
  const [runtime, setRuntime] = useState("");
  const [deviceType, setDeviceType] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [optionsFailed, setOptionsFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setOptionsFailed(false);
    void call((c) => c.ListSimulatorOptions({})).then((r) => {
      if (!live) return;
      if (!r.ok) {
        setOptionsFailed(true);
        return;
      }
      setOptions(r.value);
      if (r.value.defaultChoice !== null) {
        setRuntime(r.value.defaultChoice.runtime);
        setDeviceType(r.value.defaultChoice.deviceType);
      } else if (r.value.runtimes[0] !== undefined) {
        setRuntime(r.value.runtimes[0].identifier);
        setDeviceType(typeFor(r.value, r.value.runtimes[0].identifier, ""));
      }
    });
    return () => {
      live = false;
    };
  }, [attempt]);
  const types = options?.runtimes.find((r) => r.identifier === runtime)?.deviceTypes ?? [];
  const typeName = types.find((t) => t.identifier === deviceType)?.name ?? "";
  const create = (): void => {
    if (busy || runtime === "" || deviceType === "") return;
    setBusy(true);
    setError(null);
    void call((c) => c.CreateSimulator({ runtime, deviceType, name: typeName })).then((r) => {
      setBusy(false);
      if (r.ok) onCreated(r.value);
      else setError(CREATE_FAILED_BY[reasonOf(r.error)] ?? CREATE_FAILED);
    });
  };
  const empty = options !== null && options.runtimes.length === 0;
  return (
    <div data-testid="new-simulator" data-runtime={runtime} data-device-type={deviceType} className="flex flex-col gap-2 rounded-md border border-border p-2">
      <p className="text-xs font-medium text-text">{NEW_SIMULATOR}</p>
      {options === null && !optionsFailed ? <p className="text-xs text-text-muted">{OPTIONS_LOADING}</p> : null}
      {optionsFailed ? (
        <div className="flex items-center gap-2 text-xs text-text-muted">
          <span data-testid="new-simulator-options-failed">{OPTIONS_FAILED}</span>
          <Button data-testid="new-simulator-retry" variant="ghost" size="xs" onClick={() => setAttempt((n) => n + 1)}>
            {RETRY}
          </Button>
        </div>
      ) : null}
      {empty ? <p className="text-xs text-text-muted">{NO_RUNTIME}</p> : null}
      {options !== null && !empty ? (
        <>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            {DEVICE_TYPE_LABEL}
            <Select value={deviceType} onValueChange={setDeviceType} disabled={busy}>
              <SelectTrigger data-testid="new-simulator-type" aria-label={DEVICE_TYPE_LABEL} size="sm" className="w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {types.map((t) => (
                  <SelectItem key={t.identifier} value={t.identifier} data-testid="new-simulator-type-option" data-option={t.identifier}>
                    {t.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
          <label className="flex flex-col gap-1 text-xs text-text-muted">
            {RUNTIME_LABEL}
            <Select
              value={runtime}
              onValueChange={(next) => {
                setRuntime(next);
                setDeviceType(typeFor(options, next, deviceType));
              }}
              disabled={busy}
            >
              <SelectTrigger data-testid="new-simulator-runtime" aria-label={RUNTIME_LABEL} size="sm" className="w-full text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {options.runtimes.map((r) => (
                  <SelectItem key={r.identifier} value={r.identifier} data-testid="new-simulator-runtime-option" data-option={r.identifier}>
                    {r.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </label>
        </>
      ) : null}
      {error !== null ? (
        <p data-testid="new-simulator-error" role="status" className="text-xs text-text-muted">
          {error}
        </p>
      ) : null}
      <div className="flex justify-end gap-1">
        {onCancel !== undefined ? (
          <Button data-testid="new-simulator-cancel" variant="ghost" size="xs" onClick={onCancel} disabled={busy}>
            {CANCEL}
          </Button>
        ) : null}
        <Button data-testid="new-simulator-create" variant="outline" size="xs" onClick={create} disabled={busy || runtime === "" || deviceType === ""}>
          {busy ? CREATING : CREATE}
        </Button>
      </div>
    </div>
  );
}

/**
 * Card 2026-12-11: a simulator's Lightweight mode (simslim), shown only while simslim is installed.
 * The switch is remembered per simulator and applies at Aftermath's next boot of it; while booted
 * slim the row shows simslim's measured memory, and a failed slim (booted stock) a small notice.
 */
function Lightweight({ device, onChanged }: { device: IosDevice; onChanged: () => void }) {
  const [pending, setPending] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const on = pending ?? device.lightweight === true;
  const change = (next: boolean): void => {
    setPending(next);
    setFailed(false);
    void call((c) => c.SetSimulatorLightweight({ udid: device.udid, on: next })).then((r) => {
      if (!r.ok) setFailed(true);
      onChanged();
      setPending(null);
    });
  };
  const notice = failed
    ? LIGHTWEIGHT_SAVE_FAILED
    : device.lightweightOffFailed === true
      ? LIGHTWEIGHT_OFF_FAILED
      : device.lightweightFailed === true
        ? LIGHTWEIGHT_FAILED
        : null;
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {device.memory !== undefined && on ? (
        <span data-testid="device-memory" className="text-xs text-text-muted" title={LIGHTWEIGHT_MEMORY_TITLE}>
          {device.memory}
        </span>
      ) : null}
      {notice !== null ? (
        <span data-testid="device-lightweight-notice" role="status" title={notice} className="flex text-status-warning">
          <Icon name="warning" size="sm" aria-label={notice} />
        </span>
      ) : null}
      <Switch
        data-testid="device-lightweight"
        data-id={device.udid}
        data-checked={on ? "true" : "false"}
        aria-label={LIGHTWEIGHT_LABEL}
        title={LIGHTWEIGHT_HINT}
        checked={on}
        disabled={pending !== null}
        onCheckedChange={change}
        className="scale-75"
      />
    </span>
  );
}

/** Asks before deleting one of Aftermath's simulators. */
function DeleteConfirm({ name, busy, onYes, onNo }: { name: string; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <li data-testid="device-delete-confirm" role="alertdialog" className="flex flex-col gap-2 rounded-md border border-border p-2 text-xs text-text">
      <p>{DELETE_ASK(name)}</p>
      <div className="flex justify-end gap-1">
        <Button data-testid="device-delete-no" variant="ghost" size="xs" onClick={onNo} disabled={busy}>
          {CANCEL}
        </Button>
        <Button data-testid="device-delete-yes" variant="destructive" size="xs" onClick={onYes} disabled={busy}>
          {DELETE}
        </Button>
      </div>
    </li>
  );
}

export function DevicePicker({
  notice,
  onChoose,
}: {
  notice?: string | undefined;
  onChoose: (device: DeviceRef, booting: boolean) => void;
}) {
  const { list, failed, refresh } = useDeviceList();
  const [formOpen, setFormOpen] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const remove = (udid: string): void => {
    setDeleting(true);
    setDeleteNotice(null);
    void call((c) => c.DeleteSimulator({ udid })).then((r) => {
      setDeleting(false);
      setConfirming(null);
      if (!r.ok) setDeleteNotice(DELETE_FAILED[reasonOf(r.error)] ?? DELETE_FAILED_OTHER);
      refresh();
    });
  };
  const created = (d: IosDevice): void => {
    setFormOpen(false);
    refresh();
    onChoose({ platform: "ios", id: d.udid, name: d.name }, d.state !== "booted");
  };
  const noSimulators = list !== null && list.ios.length === 0;
  return (
    <div data-testid="device-picker" className="flex h-full flex-col gap-4 overflow-y-auto p-4">
      {notice !== undefined ? (
        <p data-testid="device-notice" className="text-xs text-text-muted">
          {notice}
        </p>
      ) : null}
      {list === null ? (
        <p className="text-xs text-text-muted">{failed ? LIST_FAILED : LOADING}</p>
      ) : (
        <>
          <section className="flex flex-col gap-1">
            <h3 className="px-2 text-xs font-medium text-text-muted">{IOS_HEADING}</h3>
            {list.ios.length > 0 ? (
              <ul className="flex flex-col">
                {list.ios.map((d) => {
                  const ref: DeviceRef = { platform: "ios", id: d.udid, name: d.name };
                  return [
                    <Row
                      key={d.udid}
                      device={ref}
                      detail={d.runtime}
                      state={d.state}
                      stateLabel={IOS_STATE_LABEL[d.state]}
                      onChoose={() => onChoose(ref, d.state !== "booted")}
                      trailing={list.simslim === true ? <Lightweight device={d} onChanged={refresh} /> : undefined}
                      onDelete={() => {
                        setDeleteNotice(null);
                        setConfirming(d.udid);
                      }}
                    />,
                    confirming === d.udid ? (
                      <DeleteConfirm key={`${d.udid}-confirm`} name={d.name} busy={deleting} onYes={() => remove(d.udid)} onNo={() => setConfirming(null)} />
                    ) : null,
                  ];
                })}
              </ul>
            ) : null}
            {deleteNotice !== null ? (
              <p data-testid="device-delete-notice" role="status" className="px-2 text-xs text-text-muted">
                {deleteNotice}
              </p>
            ) : null}
            {noSimulators || formOpen ? (
              <NewSimulator onCreated={created} onCancel={noSimulators ? undefined : () => setFormOpen(false)} />
            ) : (
              <div className="px-1">
                <Button data-testid="new-simulator-open" variant="ghost" size="xs" onClick={() => setFormOpen(true)}>
                  <Icon name="add" size="auto" aria-hidden />
                  {NEW_SIMULATOR}
                </Button>
              </div>
            )}
          </section>
          <Section heading={ANDROID_HEADING} empty={list.android.length === 0 ? EMPTY_ANDROID : null}>
            {list.android.map((d) => {
              const ref: DeviceRef = { platform: "android", id: d.avd, name: d.name };
              return (
                <Row
                  key={d.avd}
                  device={ref}
                  detail={d.api > 0 ? `API ${d.api}` : ""}
                  state={d.state}
                  stateLabel={ANDROID_STATE_LABEL[d.state]}
                  onChoose={() => onChoose(ref, d.state !== "running")}
                />
              );
            })}
          </Section>
        </>
      )}
    </div>
  );
}
