import { type AgentId, MACHINES_COPY, MOVE_COPY, SIGN_IN_AGENTS, type SignInAgent } from "@aftermath/contracts";
import { useState } from "react";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { CloudNotice } from "@/machines/cloud-notice";
import { cloudOffered, useCloudBilling } from "@/machines/cloud-billing";
import { useCloudFrom } from "@/machines/cloud-promo";
import { useCloudWindow } from "@/machines/cloud-setup";
import { stateBadge, TONE_TEXT } from "@/machines/machine-words";
import { openSettingsTab } from "@/settings/settings-store";
import { CHIP_CLASS } from "./composer-controls";
import { type DraftPlace, draftPlace, setNewThreadPlace } from "./draft-place";
import { blockedBy, groupMachines } from "./machine-groups";
import { MACHINE_ICON, useMachines } from "./move-targets";
import { fill } from "./moves";

/*
 * Where a new thread runs, in its composer (Cloud-composer-*.dc.html): the chip with its menu, and
 * the one note under the composer when the picked machine is not ready yet.
 */

const COPY = MOVE_COPY.start;
const HERE = "\u0000here";
const CLOUD = "\u0000cloud";
export const CLOUD_HOST = MACHINES_COPY.cloudBuy.hostName;

export const isSignInAgent = (agent: AgentId): agent is SignInAgent => (SIGN_IN_AGENTS as ReadonlyArray<string>).includes(agent);

const placeName = (place: DraftPlace): string => (place.send === "here" ? MOVE_COPY.picker.thisMac : (place.machine?.name ?? (place.send === "buy" ? MOVE_COPY.picker.cloud : CLOUD_HOST)));

export function DraftMachinePicker({ place, disabled, onCloud }: { readonly place: DraftPlace; readonly disabled: boolean; readonly onCloud: () => void }) {
  const [open, setOpen] = useState(false);
  const machines = useMachines(open);
  const from = useCloudFrom(open);
  const offered = cloudOffered(useCloudBilling(undefined, false, open));
  const { bought } = useCloudWindow();
  const { own, cloud } = groupMachines(machines ?? []);
  const name = placeName(place);
  const badge = place.send === "starting" ? { icon: "spinner" as const, tone: "info" as const, motion: "spin" as const } : place.machine?.kind === "cloud" ? stateBadge(place.machine) : null;
  const options: ComboboxOption[] = [
    { value: HERE, label: MOVE_COPY.picker.thisMac, description: machines?.find((m) => m.kind === "this-mac")?.name, icon: "computer", group: MOVE_COPY.picker.yours, testId: "draft-machine-here" },
    ...own.map((m) => ({
      value: m.id,
      label: m.name,
      description: blockedBy(m) ?? MOVE_COPY.picker.available,
      icon: MACHINE_ICON[m.kind],
      group: MOVE_COPY.picker.yours,
      disabled: blockedBy(m) !== null,
      testId: "draft-machine-option",
      data: { "data-host-id": m.id },
    })),
    ...cloud.map((m) => ({
      value: m.id,
      label: m.name,
      description: COPY.cloudHint,
      icon: "cloud" as const,
      meta: stateBadge(m).text,
      disabled: draftPlace({ place: m.id, stage: "pick", made: null, machines: cloud, agents: null, agent: "claude" }).send === "away",
      testId: "draft-machine-option",
      data: { "data-host-id": m.id },
    })),
    ...(cloud.length > 0 || !offered
      ? []
      : [{ value: CLOUD, label: MOVE_COPY.picker.cloud, description: COPY.cloudHint, icon: "cloud" as const, meta: bought === null ? (from ?? undefined) : undefined, testId: "draft-machine-cloud" }]),
  ];
  return (
    <Combobox
      aria-label={COPY.menu}
      searchPlaceholder="Search machines…"
      options={options}
      value={place.send === "here" ? HERE : (place.machine?.id ?? CLOUD)}
      onValueChange={(value) => {
        if (value === CLOUD) onCloud();
        else setNewThreadPlace(value === HERE ? null : value);
      }}
      open={open}
      onOpenChange={setOpen}
      loading={machines === null}
      disabled={disabled}
      side="top"
      contentTestId="draft-machine-menu"
      contentClassName="w-84"
      trigger={
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="draft-machine"
          data-place={place.send}
          aria-label={fill(COPY.label, { name })}
          title={fill(COPY.label, { name })}
          className={cn(CHIP_CLASS, "min-w-0 shrink gap-1.5 overflow-hidden data-[state=open]:bg-s3-fill")}
        >
          {badge === null ? (
            <Icon name={place.machine === null ? (place.send === "here" ? "computer" : "cloud") : MACHINE_ICON[place.machine.kind]} size="sm" className="text-text-muted" aria-hidden="true" />
          ) : (
            <Icon name={badge.icon} size="sm" className={cn(TONE_TEXT[badge.tone], badge.motion === "spin" && "motion-safe:animate-spin")} aria-hidden="true" />
          )}
          <span className="min-w-0 truncate @max-md/panel:hidden">{name}</span>
          <Icon name="chevronDown" size="sm" className="text-text-muted @max-md/panel:hidden" aria-hidden="true" />
        </Button>
      }
    />
  );
}

/** Under the composer: the picked machine starts, needs an agent connected, or cannot take a thread. */
export function DraftPlaceNote({ place, agent, agentLabel, onConnect }: { readonly place: DraftPlace; readonly agent: AgentId; readonly agentLabel: string; readonly onConnect: () => void }) {
  if (place.send === "starting")
    return (
      <CloudNotice
        data-testid="draft-place-starting"
        className="mt-2.5"
        icon={<Icon name="spinner" size="sm" className="text-status-info motion-safe:animate-spin" aria-hidden="true" />}
        title={COPY.starting.title}
        note={COPY.starting.note}
      />
    );
  if (place.send === "connect")
    return (
      <CloudNotice
        data-testid="draft-place-connect"
        className="mt-2.5"
        icon={<AgentTile agent={agent} />}
        title={connectTitle(agentLabel, place.machine?.kind === "cloud" ? null : placeName(place))}
        note={fill(COPY.connect.note, { agent: agentLabel })}
      >
        <Button type="button" size="sm" data-testid="draft-place-connect-button" onClick={onConnect}>
          {COPY.connect.action}
        </Button>
      </CloudNotice>
    );
  if (place.send !== "away") return null;
  const m = place.machine;
  return (
    <CloudNotice data-testid="draft-place-away" tone="warning" className="mt-2.5" title={fill(COPY.away.title, { name: placeName(place) })} note={m === null ? undefined : (blockedBy(m) ?? stateBadge(m).text)}>
      <Button type="button" variant="secondary" size="sm" onClick={() => openSettingsTab("machines")}>
        {COPY.away.action}
      </Button>
    </CloudNotice>
  );
}

/** `machine` null: the cloud host. */
export const connectTitle = (agent: string, machine: string | null): string => fill(COPY.connect.title, { agent, name: machine ?? COPY.connect.yours });

export function AgentTile({ agent }: { readonly agent: AgentId }) {
  return (
    <span aria-hidden="true" className="flex size-7.5 shrink-0 items-center justify-center rounded-md bg-s3-fill">
      <AgentLogoMark agent={agent} size="md" />
    </span>
  );
}
