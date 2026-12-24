import { NOTIFY_WHEN, type NotifySettings, type NotifyWhen } from "@aftermath/contracts";
import { Effect } from "effect";
import { useEffect, useRef, useState } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call, onConnected } from "@/data/connection";
import { RowNote } from "./row-note";
import { ManagedLabel, useLocked } from "./managed";

type NotifyKey = keyof Omit<NotifySettings, "when">;

const KIND_ROWS: ReadonlyArray<{
  readonly key: NotifyKey;
  readonly label: string;
  readonly hint?: string;
}> = [
  { key: "enabled", label: "Notifications", hint: "Show a notification when something needs you" },
  { key: "approval", label: "Approval needed" },
  { key: "turnCompleted", label: "Turn finished" },
  { key: "turnFailed", label: "Turn failed" },
  { key: "boardNeedsYou", label: "Board card needs you" },
  { key: "boardMerged", label: "Board card merged" },
  { key: "sound", label: "Sound" },
];
const WHEN_LABEL: Readonly<Record<NotifyWhen, string>> = {
  background: "When Aftermath is in the background",
  "background-or-hidden": "In the background, or when the thread isn't visible",
};
const UPDATE_FAILED = "Could not save the change. Try again.";
const TEST_FAILED = "Could not send the test notification.";
const TEST_SENT = "Test notification sent.";

/** Notifications: the master switch, the three kinds, sound, when to notify and a test button. */
export function NotificationsSection({ notify }: { readonly notify: NotifySettings }) {
  const [error, setError] = useState<string | null>(null);
  const enabledLocked = useLocked("notify.enabled");
  const [testResult, setTestResult] = useState<string | null>(null);

  /** The owner's own phones that get pushes from this Mac: no phone, no row. */
  const [phones, setPhones] = useState<readonly string[]>([]);
  useEffect(
    () =>
      onConnected(() =>
        Effect.sync(() => {
          void call((c) => c.GetApnsStatus({})).then((r) => {
            if (r.ok) setPhones(r.value.phones ?? []);
          });
        }),
      ),
    [],
  );

  /** The newest value sent or received, so a second click inside one round trip builds on the first. */
  const latest = useRef(notify);
  const seen = useRef(notify);
  if (seen.current !== notify) {
    seen.current = notify;
    latest.current = notify;
  }
  const update = (patch: Partial<NotifySettings>): void => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setError(null);
    void call((c) => c.UpdateSettings({ notify: next })).then((r) => {
      if (!r.ok) {
        latest.current = seen.current;
        setError(UPDATE_FAILED);
      }
    });
  };
  const sendTest = (): void => {
    setTestResult(null);
    void call((c) => c.SendTestNotification({})).then((r) =>
      setTestResult(r.ok ? TEST_SENT : TEST_FAILED),
    );
  };

  return (
    <Section data-testid="settings-notifications" title="Notifications">
      {KIND_ROWS.map(({ key, label, hint }) => {
        const checked = notify[key] ?? true;
        return (
          // The kinds sit under the master switch, indented as its children (UI v2).
          <SettingRow
            key={key}
            label={key === "enabled" ? <ManagedLabel setting="notify.enabled">{label}</ManagedLabel> : label}
            hint={hint}
            className={key === "enabled" ? undefined : "pl-10"}
          >
            <Switch
              disabled={key === "enabled" && enabledLocked}
              data-testid={`notify-toggle-${key}`}
              data-checked={checked ? "true" : "false"}
              checked={checked}
              onCheckedChange={(next) => update({ [key]: next })}
            />
          </SettingRow>
        );
      })}
      {phones.length === 0 ? null : (
        <SettingRow
          className="pl-10"
          label={
            <>
              Also on your iPhone
              <span data-testid="notify-iphone-name" className="ml-2.5 font-normal text-text-muted">
                {phones.length === 1 ? phones[0] : `${phones.length} phones`}
              </span>
            </>
          }
        >
          <Switch data-testid="notify-toggle-iphone" data-checked={notify.iphone === false ? "false" : "true"} checked={notify.iphone !== false} onCheckedChange={(iphone) => update({ iphone })} />
        </SettingRow>
      )}
      <SettingRow label="When">
        <Select value={notify.when} onValueChange={(when) => update({ when: when as NotifyWhen })}>
          <SelectTrigger data-testid="notify-when" aria-label="Notify when" size="sm" className="shrink-0">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {NOTIFY_WHEN.map((w) => (
              <SelectItem key={w} value={w} data-testid={`notify-when-${w}`}>
                {WHEN_LABEL[w]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow label="Test notification" hint={testResult ?? undefined}>
        <Button data-testid="notify-test" variant="secondary" size="sm" onClick={sendTest}>
          Send test notification
        </Button>
      </SettingRow>
      {error === null ? null : (
        <RowNote data-testid="settings-error" tone="danger">
          {error}
        </RowNote>
      )}
    </Section>
  );
}
