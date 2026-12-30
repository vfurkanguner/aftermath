import { AGENT_NAMES, type Bot, type CloudBilling, type CloudPackage, type Machine, SIGN_IN_AGENTS, type SignInAgent } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { useMachines } from "@/chat/move-targets";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Spinner } from "@/components/ui/spinner";
import { useProject, useThreadMeta } from "@/data/store";
import { cn } from "@/lib/utils";
import { cloudOffered, useCloudBilling } from "@/machines/cloud-billing";
import { useCloudFrom } from "@/machines/cloud-promo";
import { connectAgentsOn, openCloudWindow } from "@/machines/cloud-setup";
import { hoursLeftText } from "@/machines/machine-words";
import { useHostGithub } from "@/machines/use-host-github";
import { openSettingsTab } from "@/settings/settings-store";
import { BotAvatar } from "./bot-avatar";
import { keysAlong } from "./bot-words";
import { changeBot } from "./bots-store";

/* A bot's page "When this Mac is off": it goes on in the owner's own cloud, or waits. */

function Choice({ icon, title, note, on, disabled = false, onPick }: { readonly icon: IconName; readonly title: string; readonly note: string; readonly on: boolean; readonly disabled?: boolean; readonly onPick: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} disabled={disabled} data-testid={`bot-off-${title.split(" ")[0]!.toLowerCase()}`} onClick={onPick} className="flex min-h-16 w-full items-center gap-3 px-3.5 py-2 text-left outline-none enabled:hover:bg-s3-fill focus-visible:bg-s3-fill">
      <Icon name={icon} size="lg" className="shrink-0 text-text-muted" aria-hidden="true" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-base font-medium text-text">{title}</span>
        <span className="text-ui-sm text-text-muted">{note}</span>
      </span>
      <span aria-hidden="true" className={cn("flex size-4.5 shrink-0 items-center justify-center rounded-full border-2", on ? "border-text" : "border-control-ring")}>
        {on ? <span className="size-2 rounded-full bg-text" /> : null}
      </span>
    </button>
  );
}

const Row = ({ time, icon, tint, words, end }: { readonly time: string; readonly icon: IconName; readonly tint: string; readonly words: string; readonly end: ReactNode }) => (
  <span className="bot-night-row">
    <time>{time}</time>
    <Icon name={icon} size="sm" weight="fill" className={tint} />
    {words}
    <em>{end}</em>
  </span>
);
const Bar = ({ title }: { readonly title: string }) => (
  <span className="bot-night-bar">
    <i />
    <i />
    <i />
    <span>{title}</span>
  </span>
);

/** What a night in the cloud is, with this bot in it, and the button that gets it. */
function Promo({ bot }: { readonly bot: Bot }) {
  const from = useCloudFrom();
  return (
    <div data-testid="bot-off-promo" className="overflow-hidden rounded-card border border-sidebar-line bg-surface">
      <div aria-hidden="true" className="bot-night">
        <div className="bot-night-window bot-night-mac">
          <Bar title="This Mac" />
          <span className="bot-night-asleep">
            <Icon name="sleep" size="sm" weight="fill" />
            Asleep
          </span>
          {["Checkout refactor", "Error logs", "Share dialog", "Parser"].map((t) => (
            <span key={t} className="bot-night-line">
              {t}
            </span>
          ))}
        </div>
        <div className="bot-night-window bot-night-cloud">
          <Bar title="Aftermath Cloud" />
          <span className="bot-night-who">
            <BotAvatar look={bot.look} className="size-8.5" />
            <span>
              <span className="truncate">{bot.name}</span>
              <small>Working while you sleep</small>
            </span>
          </span>
          <Row time="23:40" icon="tag" tint="bot-night-tag" words="Sorted 2 issues" end={<Icon name="check" size="sm" />} />
          <Row time="02:15" icon="copy" tint="bot-night-copy" words="Closed a repeat" end={<Icon name="check" size="sm" />} />
          <Row
            time="04:32"
            icon="bug"
            tint="bot-night-bug"
            words="Fixed the cart"
            end={
              <>
                +24<u>−3</u>
              </>
            }
          />
        </div>
      </div>
      <div className="flex flex-col items-start gap-1 border-t border-sidebar-line p-4.5">
        <h3 className="m-0 text-ui-lg font-semibold text-text">Wake up to finished work</h3>
        <p className="m-0 text-ui-base text-text-muted">Bots and threads go on when your Mac is closed.</p>
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button type="button" variant="primary" size="sm" data-testid="bot-off-get" onClick={() => openCloudWindow()}>
            <Icon name="cloud" size="sm" aria-hidden="true" />
            Get Aftermath Cloud
          </Button>
          {from === null ? null : <span className="text-ui-sm whitespace-nowrap text-text-muted">{from}</span>}
        </div>
      </div>
    </div>
  );
}

const Note = ({ icon, children, action }: { readonly icon: IconName | null; readonly children: string; readonly action?: ReactNode }) => (
  <div data-testid="bot-off-needs" role="status" className="flex min-h-12 items-center gap-3 rounded-card border border-sidebar-line bg-surface py-2 pr-2 pl-3.5">
    {icon === null ? <Spinner className="size-4 shrink-0 text-text-muted" /> : <Icon name={icon} size="sm" className="shrink-0 text-status-waiting" aria-hidden="true" />}
    <span className="min-w-0 flex-1 text-ui-base text-text">{children}</span>
    {action}
  </div>
);

/** What is missing in the cloud for this bot, and the button that sees to it. */
function Needs({ bot, hostId }: { readonly bot: Bot; readonly hostId: string | null }) {
  const project = useProject(bot.projectId);
  const agent = useThreadMeta(bot.threadId)?.agent ?? "claude";
  const github = useHostGithub(bot.macOff.needs === "github" ? hostId : null);
  switch (bot.macOff.needs) {
    case "start":
      return <Note icon={null}>Getting ready in the cloud</Note>;
    case "agent":
      return (
        <Note
          icon="warning"
          action={
            hostId !== null && (SIGN_IN_AGENTS as ReadonlyArray<string>).includes(agent) ? (
              <Button type="button" size="sm" variant="chip" data-testid="bot-off-connect" onClick={() => connectAgentsOn(hostId, { project: null, text: "", start: () => {}, agent: agent as SignInAgent })}>
                Connect
              </Button>
            ) : undefined
          }
        >
          {`${AGENT_NAMES[agent]} isn’t connected`}
        </Note>
      );
    case "github":
      return (
        <Note
          icon="warning"
          action={
            hostId === null ? undefined : (
              <Button type="button" size="sm" variant="chip" data-testid="bot-off-connect" disabled={github.busy} onClick={github.connect}>
                Connect
              </Button>
            )
          }
        >
          GitHub isn’t connected
        </Note>
      );
    case "project":
      return <Note icon="warning">{`${project?.name ?? "Its project"} isn’t reachable from the cloud`}</Note>;
    default:
      return null;
  }
}

/** The owner's own cloud host (never a team's), or the package that is about to have one. */
export const ownCloud = (machines: ReadonlyArray<Machine> | null, billing: CloudBilling | null | undefined): { readonly hostId: string | null; readonly pack: CloudPackage | null } | null => {
  const host = machines?.find((m) => m.kind === "cloud" && m.cloud != null && m.cloud.teamId == null) ?? null;
  const pack = billing?.packages.find((p) => p.active && (host === null || p.hostId === host.id)) ?? null;
  if (pack === null && (host === null || billing?.on === true)) return null;
  return { hostId: host?.id ?? null, pack };
};

export function MacOff({ bot }: { readonly bot: Bot }) {
  const machines = useMachines(true);
  const billing = useCloudBilling();
  const [error, setError] = useState<string | null>(null);
  const known = machines !== null && billing !== undefined;
  const cloud = ownCloud(machines, billing);
  const works = bot.macOff.works;
  const pick = (to: boolean): void => {
    if (to !== works) void changeBot((c) => c.UpdateBot({ botId: bot.id, worksWhenMacOff: to })).then(setError);
  };
  const offer = cloud?.pack == null ? undefined : billing?.offers[cloud.pack.size];
  const along = keysAlong(bot.keys.map((k) => k.name));
  return (
    <>
      <div role="radiogroup" aria-label="When this Mac is off">
        <SectionGroup>
          <Choice icon="cloudMoon" title="Keeps working" note={known && cloud === null ? "Needs Aftermath Cloud" : "In Aftermath Cloud, until this Mac is back"} on={works} disabled={!works && cloud === null} onPick={() => pick(true)} />
          <Choice icon="sleep" title="Waits" note="It catches up when this Mac is back" on={!works} onPick={() => pick(false)} />
        </SectionGroup>
      </div>
      {error === null ? null : (
        <p role="alert" className="m-0 px-1 text-ui-base text-danger-text">
          {error}
        </p>
      )}
      {!known ? null : cloud === null ? (
        cloudOffered(billing) ? <Promo bot={bot} /> : null
      ) : (
        <>
          {works ? <Needs bot={bot} hostId={cloud.hostId} /> : null}
          {cloud.pack === null || offer === undefined ? null : (
            <SectionGroup>
              <button type="button" data-testid="bot-off-package" onClick={() => openSettingsTab("machines")} className="flex min-h-14 w-full items-center gap-3 px-3.5 py-2 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill">
                <Icon name="cloud" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-ui-base font-medium text-text">Aftermath Cloud</span>
                  <span className="text-ui-sm text-text-muted tabular-nums">{cloud.pack.hoursLeft > offer.hours ? hoursLeftText(cloud.pack.hoursLeft) : `${Math.max(0, Math.ceil(cloud.pack.hoursLeft))} of ${offer.hours} hours left`}</span>
                </span>
                <Icon name="chevronRight" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
              </button>
            </SectionGroup>
          )}
          {along === null || !works ? null : (
            <p data-testid="bot-off-keys" className="m-0 flex items-start gap-2.5 px-1 text-ui-base text-text-muted">
              <Icon name="key" size="sm" className="mt-0.5 shrink-0" aria-hidden="true" />
              {along}
            </p>
          )}
        </>
      )}
    </>
  );
}
