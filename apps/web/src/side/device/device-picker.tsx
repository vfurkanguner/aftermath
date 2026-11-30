import type { AndroidDevice, DeviceList, IosDevice } from "@aftermath/contracts";
import { SmartphoneIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import type { DeviceRef } from "./device-store";

/*
 * The Device tab's picker: the server's iOS simulators and Android AVDs (`ListDevices`), refreshed
 * while it shows. Choosing one hands its ref back with whether the open will boot it.
 */

export const IOS_HEADING = "iOS Simulators";
export const ANDROID_HEADING = "Android Emulators";
const EMPTY_IOS = "No simulators. Install an iOS runtime in Xcode.";
const EMPTY_ANDROID = "No emulators. Create an AVD in Android Studio.";
const LOADING = "Looking for devices…";
const LIST_FAILED = "Couldn't list devices";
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
export const useDeviceList = (): { list: DeviceList | null; failed: boolean } => {
  const [list, setList] = useState<DeviceList | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = (): void => {
      void call((c) => c.ListDevices({})).then((r) => {
        if (!live) return;
        if (r.ok) {
          setList(r.value);
          setFailed(false);
        } else setFailed(true);
        timer = setTimeout(ask, REFRESH_MS);
      });
    };
    ask();
    return () => {
      live = false;
      if (timer !== null) clearTimeout(timer);
    };
  }, []);
  return { list, failed };
};

function Row({
  device,
  detail,
  state,
  stateLabel,
  onChoose,
}: {
  device: DeviceRef;
  detail: string;
  state: string;
  stateLabel: string;
  onChoose: () => void;
}) {
  return (
    <li>
      <button
        type="button"
        data-testid="device-row"
        data-platform={device.platform}
        data-id={device.id}
        data-state={state}
        onClick={onChoose}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-text outline-none hover:bg-sidebar focus-visible:ring-1 focus-visible:ring-border"
      >
        <SmartphoneIcon className="size-3.5 shrink-0 text-text-muted" aria-hidden />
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

export function DevicePicker({
  notice,
  onChoose,
}: {
  notice?: string | undefined;
  onChoose: (device: DeviceRef, booting: boolean) => void;
}) {
  const { list, failed } = useDeviceList();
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
          <Section heading={IOS_HEADING} empty={list.ios.length === 0 ? EMPTY_IOS : null}>
            {list.ios.map((d) => {
              const ref: DeviceRef = { platform: "ios", id: d.udid, name: d.name };
              return (
                <Row
                  key={d.udid}
                  device={ref}
                  detail={d.runtime}
                  state={d.state}
                  stateLabel={IOS_STATE_LABEL[d.state]}
                  onChoose={() => onChoose(ref, d.state !== "booted")}
                />
              );
            })}
          </Section>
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
