import { NOTIFY_WHEN, type NotifySettings, type NotifyWhen } from "@aftermath/contracts";
import { useRef, useState } from "react";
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
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

type NotifyKey = keyof Omit<NotifySettings, "when">;

const KIND_ROWS: ReadonlyArray<{
  readonly key: NotifyKey;
  readonly label: string;
  readonly hint?: string;
}> = [
  {
    key: "enabled",
    label: "Notifications",
    hint: "The master switch for every notification below.",
  },
  {
    key: "approval",
    label: "Approval needed",
    hint: "A chat is waiting for you to allow or deny a tool.",
  },
  { key: "turnCompleted", label: "Turn finished" },
  { key: "turnFailed", label: "Turn failed" },
  {
    key: "boardNeedsYou",
    label: "Board card needs you",
    hint: "A card is stuck waiting for you, or a merge queue is paused or failing.",
  },
  { key: "boardMerged", label: "Board card merged" },
  { key: "sound", label: "Sound" },
];
const WHEN_LABEL: Readonly<Record<NotifyWhen, string>> = {
  background: "When Aftermath is in the background",
  "background-or-hidden": "In the background, or when the chat isn't visible",
};
const FOCUS_NOTE = "macOS Focus modes apply: while a Focus is on, notifications stay quiet.";
const UPDATE_FAILED = "Could not save the change. Try again.";
const TEST_FAILED = "Could not send the test notification.";
const TEST_SENT = "Test notification sent.";

/** Notifications: the master switch, the three kinds, sound, when to notify and a test button. */
export function NotificationsSection({ notify }: { readonly notify: NotifySettings }) {
  const [error, setError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<string | null>(null);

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
    <Section data-testid="settings-notifications" title="Notifications" description={FOCUS_NOTE}>
      {KIND_ROWS.map(({ key, label, hint }) => {
        const checked = notify[key] ?? true;
        return (
          <SettingRow key={key} label={label} hint={hint}>
            <Switch
              data-testid={`notify-toggle-${key}`}
              data-checked={checked ? "true" : "false"}
              checked={checked}
              onCheckedChange={(next) => update({ [key]: next })}
            />
          </SettingRow>
        );
      })}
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
      <SettingRow label="Test notification" hint={testResult ?? "Sends one now, as the next notification would look."}>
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
