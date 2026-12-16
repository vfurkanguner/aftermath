import type { ChatPrefs } from "@aftermath/contracts";
import { useState } from "react";
import { SettingRow } from "@/components/ui/field";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { RowNote } from "./row-note";

/** AFT-530 copy. */
export const SUGGEST_NEXT_LABEL = "Suggest next message";
const SUGGEST_NEXT_HINT =
  "After a turn ends, the composer shows a suggested reply as dimmed text. Tab fills it in; nothing is sent until you send it.";
const UPDATE_FAILED = "Could not save the change. Try again.";

/** Settings › Chat: the suggested next message (`chat.suggestNext`). */
export function ChatSection({ chat }: { readonly chat: ChatPrefs }) {
  const [error, setError] = useState<string | null>(null);
  const update = (suggestNext: boolean): void => {
    setError(null);
    void call((c) => c.UpdateSettings({ chat: { ...chat, suggestNext } })).then((r) => {
      if (!r.ok) setError(UPDATE_FAILED);
    });
  };
  return (
    <Section data-testid="settings-chat" title="Chat">
      <SettingRow label={SUGGEST_NEXT_LABEL} hint={SUGGEST_NEXT_HINT}>
        <Switch
          data-testid="chat-suggest-next"
          data-checked={chat.suggestNext ? "true" : "false"}
          checked={chat.suggestNext}
          onCheckedChange={update}
          aria-label={SUGGEST_NEXT_LABEL}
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
