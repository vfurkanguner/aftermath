import type { OutsideAgent, OutsideKind, OutsidePrefs } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { Section, SectionGroup } from "@/components/ui/section";
import { StatusDot } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { ConnectOutsideDialog, CopyLine, DisconnectOutsideDialog, OutsideAgentDialog, PERMISSION_LABEL } from "@/outside/outside-dialogs";
import { OutsideIcon } from "@/outside/outside-icon";
import { heardFrom, useOutside } from "@/outside/outside-store";
import { useLocked } from "./managed";
import { RowNote } from "./row-note";
import { selectSettingsTab } from "./settings-store";

const LABEL = "Let other agents use Aftermath";
const CAN: ReadonlyArray<{ readonly icon: IconName; readonly text: string }> = [
  { icon: "chat", text: "Start threads and read their answers" },
  { icon: "board", text: "Add cards to your board" },
  { icon: "trusted", text: "You approve every agent once" },
];
const SAVE_FAILED = "Could not save the change. Try again.";
const EXAMPLE = 'thread start "Find the slow test"';

function Row({ icon, title, hint, children }: { readonly icon: ReactNode; readonly title: string; readonly hint: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-15 items-center gap-3 px-3.5 py-2.5">
      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-s3-fill text-s3-muted">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-ui-base font-medium text-text">{title}</span>
        <span className="text-ui-sm text-text-muted">{hint}</span>
      </span>
      {children}
    </div>
  );
}

const Can = ({ dim = false }: { readonly dim?: boolean }) => (
  <ul data-testid="outside-can" className={cn("grid grid-cols-3 gap-2.5", dim && "opacity-45")}>
    {CAN.map(({ icon, text }) => (
      <li key={text} className="flex flex-col gap-3 rounded-card border border-sidebar-line p-4 text-ui-base text-text">
        <Icon name={icon} aria-hidden="true" />
        {text}
      </li>
    ))}
  </ul>
);

/** Settings › Outside agents: the switch, the agents let in, and the terminal's own line. */
export function OutsideSection({ prefs }: { readonly prefs: OutsidePrefs }) {
  const { agents, command, failed, moved, url } = useOutside();
  const locked = useLocked("outside.allowed");
  const [error, setError] = useState(false);
  const [connecting, setConnecting] = useState<OutsideKind | "choose" | null>(null);
  const [open, setOpen] = useState<{ readonly id: string; readonly leaving: boolean } | null>(null);
  const shown = agents.find((a) => a.id === open?.id);
  const set = (allowed: boolean): void => {
    setError(false);
    void call((c) => c.UpdateSettings({ outside: { allowed } })).then((r) => setError(!r.ok));
  };

  if (locked) {
    return (
      <>
        <SectionGroup data-testid="outside-managed">
          <Row icon={<Icon name="organization" />} title="Your organization turned this off" hint="Ask an admin if you need it.">
            <Button variant="chip" size="compact" onClick={() => selectSettingsTab("org")}>
              See admins
            </Button>
          </Row>
        </SectionGroup>
        <Can dim />
      </>
    );
  }
  return (
    <>
      <SectionGroup data-testid="settings-outside">
        <Row icon={<Icon name="agent" />} title={LABEL} hint="Claude Code in your terminal, Cursor and others">
          <Switch data-testid="outside-allowed" data-checked={prefs.allowed ? "true" : "false"} checked={prefs.allowed} onCheckedChange={set} aria-label={LABEL} />
        </Row>
        {error ? (
          <RowNote data-testid="settings-error" tone="danger">
            {SAVE_FAILED}
          </RowNote>
        ) : null}
        {prefs.allowed && failed ? (
          <RowNote data-testid="outside-failed" tone="danger">
            Other apps on this Mac hold every address Aftermath tried. Turn this off and on to try again.
          </RowNote>
        ) : null}
        {prefs.allowed && moved === true && agents.length > 0 ? (
          <RowNote data-testid="outside-moved" tone="danger">
            Another app holds the address your agents connect to, so they can’t reach Aftermath. Quit that app, then turn this off and on.
          </RowNote>
        ) : null}
      </SectionGroup>
      {!prefs.allowed ? (
        <Can />
      ) : (
        <>
          <Section
            title="Connected"
            actions={
              <Button data-testid="outside-connect-open" variant="outline" size="compact" disabled={url === null} onClick={() => setConnecting("choose")}>
                <Icon name="add" size="sm" aria-hidden="true" />
                Connect an agent
              </Button>
            }
          >
            {agents.length === 0 ? (
              <p data-testid="outside-none" className="px-4 py-5.5 text-center text-ui-base text-text-muted">
                No agent is connected yet.
              </p>
            ) : (
              agents.map((a) => <AgentRow key={a.id} agent={a} onOpen={() => setOpen({ id: a.id, leaving: false })} onAgain={() => setConnecting(a.kind)} />)
            )}
          </Section>
          {command === null ? null : (
            <Section title="In the terminal" grouped={false}>
              <CopyLine text={`${command} ${EXAMPLE}`} testId="outside-command" />
            </Section>
          )}
        </>
      )}
      {connecting === null ? null : <ConnectOutsideDialog first={connecting === "choose" ? undefined : connecting} onClose={() => setConnecting(null)} />}
      {shown === undefined ? null : open?.leaving === true ? (
        <DisconnectOutsideDialog agent={shown} onClose={() => setOpen(null)} />
      ) : (
        <OutsideAgentDialog agent={shown} onDisconnect={() => setOpen({ id: shown.id, leaving: true })} onClose={() => setOpen(null)} />
      )}
    </>
  );
}

function AgentRow({ agent, onOpen, onAgain }: { readonly agent: OutsideAgent; readonly onOpen: () => void; readonly onAgain: () => void }) {
  const heard = heardFrom(agent.lastUsedAt, Date.now());
  return (
    <div data-testid="outside-row" data-kind={agent.kind}>
      <Row icon={<OutsideIcon kind={agent.kind} />} title={agent.name} hint={agent.signedOut ? <span className="text-status-warning">Its sign-in ended after 30 days</span> : PERMISSION_LABEL[agent.permission]}>
        {agent.signedOut ? (
          <Button variant="chip" size="compact" onClick={onAgain}>
            Connect again
          </Button>
        ) : (
          <span className="flex items-center gap-2 text-ui-sm text-text-muted">
            {heard === "Now" ? <StatusDot tone="success" /> : null}
            {heard}
          </span>
        )}
        <Button data-testid="outside-open" variant="quiet" size="icon-compact" aria-label={`${agent.name}: what it may do`} onClick={onOpen}>
          <Icon name="more" aria-hidden="true" />
        </Button>
      </Row>
    </div>
  );
}
