import { type AgentId, COMMAND_SOURCE_LABELS, type CommandSource, type ComposerCommand } from "@aftermath/contracts";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { type Hue, HUE_TEXT } from "@/components/ui/hue";
import { Icon, type IconName } from "@/components/ui/icon";
import { useAgents } from "@/data/store";
import { cn } from "@/lib/utils";
import { PickMenu } from "./pick-menu";
import { agentTone, type TokenTone } from "./token";

/** Ids under the composer's own `useId`: several chat panels show at once. */
export const commandOptionId = (menuId: string, i: number): string => `${menuId}-cmd-${i}`;

/** Where a command comes from, as an icon in its colour; the agent's own wear its logo. */
const SOURCE_LOOK: Readonly<Record<Exclude<CommandSource, "builtin">, { readonly icon: IconName; readonly hue: Hue }>> = {
  project: { icon: "fileCode", hue: "blue" },
  personal: { icon: "account", hue: "violet" },
  plugin: { icon: "layers", hue: "amber" },
  skill: { icon: "auto", hue: "teal" },
  "fill-in": { icon: "tweaks", hue: "pink" },
};

export const commandTone = (source: CommandSource, agent: AgentId | undefined): TokenTone => (source === "builtin" ? agentTone(agent) : SOURCE_LOOK[source].hue);

export function CommandIcon({ source, agent }: { source: CommandSource; agent: AgentId }) {
  if (source === "builtin") return <BrandLogo id={agentLogoId(agent)} size="sm" />;
  const { icon, hue } = SOURCE_LOOK[source];
  return <Icon name={icon} size="sm" aria-hidden="true" className={cn("shrink-0", HUE_TEXT[hue])} />;
}

/**
 * AFT-587: the "/" menu: the chat's commands, grouped by where they come from (the agent's
 * built-ins under its name, the project's, the owner's, a plugin's, skills, Aftermath's fill-ins),
 * each with its description and argument hint.
 */
export function CommandMenu({
  id,
  agent,
  items,
  active,
  onHover,
  onChoose,
}: {
  id: string;
  agent: AgentId;
  items: ReadonlyArray<ComposerCommand>;
  active: number;
  onHover: (i: number) => void;
  onChoose: (item: ComposerCommand) => void;
}) {
  const agentName = useAgents().find((a) => a.id === agent)?.label;
  return (
    <PickMenu
      name="command"
      label="Commands"
      id={id}
      optionId={(i) => commandOptionId(id, i)}
      rows={items.map((c) => ({
        key: `${c.source}:${c.name}`,
        group: (c.source === "builtin" ? agentName : undefined) ?? COMMAND_SOURCE_LABELS[c.source],
        data: { "data-command": c.name, "data-source": c.source },
        content: (
          <>
            <CommandIcon source={c.source} agent={agent} />
            <span className="shrink-0 font-medium">/{c.name}</span>
            {c.argumentHint === "" ? null : <span className="max-w-2/5 min-w-0 shrink-0 truncate text-text-muted">{c.argumentHint}</span>}
            <span className="min-w-0 truncate text-text-muted">{c.description}</span>
          </>
        ),
      }))}
      active={active}
      onHover={onHover}
      onChoose={(i) => onChoose(items[i]!)}
    />
  );
}
