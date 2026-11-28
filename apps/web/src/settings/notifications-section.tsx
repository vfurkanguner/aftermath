import { NOTIFY_WHEN, type NotifySettings, type NotifyWhen } from "@aftermath/contracts";
import { useState } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { call } from "@/data/connection";
import { ActionButton, Row, Section, Switch } from "./controls";

type NotifyKey = keyof Omit<NotifySettings, "when">;

const KIND_ROWS: ReadonlyArray<{ readonly key: NotifyKey; readonly label: string; readonly hint?: string }> = [
  { key: "enabled", label: "Notifications", hint: "The master switch for every notification below." },
  { key: "approval", label: "Approval needed", hint: "A chat is waiting for you to allow or deny a tool." },
  { key: "turnCompleted", label: "Turn finished" },
  { key: "turnFailed", label: "Turn failed" },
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

  const update = (next: NotifySettings): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ notify: next })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  const sendTest = (): void => {
    setTestResult(null);
    void call((c) => c.SendTestNotification({})).then((r) => setTestResult(r.ok ? TEST_SENT : TEST_FAILED));
  };

  return (
    <Section testId="settings-notifications" title="Notifications" note={FOCUS_NOTE}>
      {KIND_ROWS.map(({ key, label, hint }) => (
        <Row key={key} label={label} hint={hint}>
          <Switch
            testId={`notify-toggle-${key}`}
            label={label}
            checked={notify[key]}
            onChange={(next) => update({ ...notify, [key]: next })}
          />
        </Row>
      ))}
      <Row label="When">
        <Select value={notify.when} onValueChange={(when) => update({ ...notify, when: when as NotifyWhen })}>
          <SelectTrigger data-testid="notify-when" size="sm" className="max-w-[320px] text-xs">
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
      </Row>
      <Row label="Send test notification" hint={testResult ?? undefined}>
        <ActionButton testId="notify-test" onClick={sendTest}>
          Send test notification
        </ActionButton>
      </Row>
      {error === null ? null : (
        <div data-testid="settings-error" role="alert" className="px-4 py-2 text-xs text-danger">
          {error}
        </div>
      )}
    </Section>
  );
}
