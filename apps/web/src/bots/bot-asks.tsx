import type { Bot, BotAsk } from "@aftermath/contracts";
import { useState } from "react";
import { Icon, type IconName } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { changeBot } from "./bots-store";

const ROWS: ReadonlyArray<{ readonly ask: BotAsk; readonly icon: IconName; readonly label: string }> = [
  { ask: "code", icon: "code", label: "Change code" },
  { ask: "issues", icon: "tag", label: "Label and close issues" },
  { ask: "people", icon: "chat", label: "Write to people" },
  { ask: "keys", icon: "key", label: "Change things with a key" },
];

/** What it does by itself, and what it asks about first. */
export function BotAsksRows({ bot }: { readonly bot: Bot }) {
  const [error, setError] = useState<string | null>(null);
  /** All of them are sent together: one change at a time. */
  const [busy, setBusy] = useState(false);
  const set = async (asks: Bot["asks"]): Promise<void> => {
    setBusy(true);
    setError(await changeBot((c) => c.UpdateBot({ botId: bot.id, asks })));
    setBusy(false);
  };
  return (
    <div className="flex flex-col gap-3">
      <SectionGroup>
        {ROWS.map(({ ask, icon, label }) => (
          <div key={ask} className="flex min-h-12 items-center gap-3 pr-1.5 pl-3.5">
            <Icon name={icon} size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
            <span className="min-w-0 flex-1 text-ui-base font-medium text-text">{label}</span>
            <Select disabled={busy} value={bot.asks[ask] ? "asks" : "does"} onValueChange={(v) => void set({ ...bot.asks, [ask]: v === "asks" })}>
              <SelectTrigger aria-label={label} data-testid={`bot-asks-${ask}`} className="h-8 w-auto border-0 bg-transparent px-2 text-ui-base text-text-muted shadow-none hover:bg-s3-fill">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="asks">Asks</SelectItem>
                <SelectItem value="does">Just does it</SelectItem>
              </SelectContent>
            </Select>
          </div>
        ))}
      </SectionGroup>
      <p className="m-0 flex items-center gap-2.5 px-1 text-ui-base text-text-muted">
        <Icon name="merge" size="sm" aria-hidden="true" />
        Merging is always yours.
      </p>
      {error === null ? null : (
        <p role="alert" className="m-0 px-1 text-ui-base text-danger-text">
          {error}
        </p>
      )}
    </div>
  );
}
