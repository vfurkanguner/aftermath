import type { Bot } from "@aftermath/contracts";
import { useState } from "react";
import { useEventSources } from "@/automations/event-picker";
import { BrandLogo } from "@/components/brand-logo";
import { Icon } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { AddKey } from "./add-key";
import { changeBot } from "./bots-store";
import { KeyMark } from "./key-mark";
import { useVaultKeys } from "./vault-store";

const ROW = "flex min-h-14 items-center gap-3 py-2 pr-3 pl-3";
const Title = ({ children }: { readonly children: string }) => <h3 className="m-0 px-1 text-ui-base font-normal text-text-muted">{children}</h3>;

/** What it reaches beside the project: GitHub, and the owner's keys, each on for this bot or not. */
export function CanUse({ bot }: { readonly bot: Bot }) {
  const keys = useVaultKeys();
  const sources = useEventSources(bot.projectId, true, false);
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const say = (change: Parameters<typeof changeBot>[0]): void => void changeBot(change).then(setError);
  return (
    <>
      <div className="flex flex-col gap-2.5">
        <Title>Connected apps</Title>
        <SectionGroup>
          <div data-testid="bot-use-github" className={ROW}>
            <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-s3-fill-2 text-text">
              <BrandLogo id="github" size="md" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base font-medium text-text">GitHub</span>
              <span className="truncate text-ui-sm text-text-muted">{sources === null ? "" : (sources.repo ?? "Not connected")}</span>
            </span>
            <Switch aria-label="GitHub" checked={bot.github} onCheckedChange={(github) => say((c) => c.UpdateBot({ botId: bot.id, github }))} />
          </div>
        </SectionGroup>
      </div>
      <div className="flex flex-col gap-2.5">
        <Title>Keys</Title>
        <SectionGroup>
          {(keys ?? []).map((k) => (
            <div key={k.id} data-testid="bot-use-key" className={ROW}>
              <KeyMark host={k.host} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-ui-base font-medium text-text">{k.name}</span>
                <span className="truncate font-mono text-ui-sm text-text-muted">{k.host}</span>
              </span>
              <Switch aria-label={k.name} checked={bot.keys.some((x) => x.id === k.id)} onCheckedChange={(on) => say((c) => c.SetBotKey({ botId: bot.id, keyId: k.id, on }))} />
            </div>
          ))}
          <button type="button" data-testid="bot-use-add-key" onClick={() => setAdding(true)} className="flex h-12 w-full items-center gap-3 px-3 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill">
            <span aria-hidden="true" className="flex w-8 justify-center text-text-muted">
              <Icon name="add" size="sm" />
            </span>
            <span className="text-ui-base font-medium text-text">Add a key</span>
          </button>
        </SectionGroup>
      </div>
      <p className="m-0 flex items-center gap-2.5 px-1 text-ui-base text-text-muted">
        <Icon name="lock" size="sm" aria-hidden="true" />
        It can use a key but never see it.
      </p>
      {error === null ? null : (
        <p role="alert" className="m-0 px-1 text-ui-base text-danger-text">
          {error}
        </p>
      )}
      {adding ? <AddKey bot={bot} onClose={() => setAdding(false)} /> : null}
    </>
  );
}
