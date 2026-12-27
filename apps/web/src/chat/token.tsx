import type { AgentId } from "@aftermath/contracts";
import { type ReactNode } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { type Hue, HUE_TEXT, HUE_TINT } from "@/components/ui/hue";
import { cn } from "@/lib/utils";

/*
 * Something named inside a sentence (a thread, a file, a card, a skill): its icon and its name on
 * a tint of its colour, in the composer and in the messages.
 */

export type TokenTone = Hue | "claude" | "plain";

/** A thread wears its agent's colour. */
export const agentTone = (agent: AgentId | undefined): TokenTone => (agent === "claude" ? "claude" : agent === undefined || agentLogoId(agent) === "openai" ? "plain" : "blue");

export const TOKEN_TONE: Readonly<Record<TokenTone, string>> = {
  ...(Object.fromEntries(Object.keys(HUE_TEXT).map((h) => [h, `${HUE_TINT[h as Hue]} ${HUE_TEXT[h as Hue]}`])) as Record<Hue, string>),
  claude: "bg-brand-claude-bg text-brand-claude",
  plain: "bg-text/12 text-text",
};

export function Token({ tone, icon, children, title, className }: { tone: TokenTone; icon: ReactNode; children: ReactNode; title?: string; className?: string }) {
  return (
    <span title={title} className={cn("inline-flex h-5.5 max-w-full min-w-0 items-center gap-1.25 rounded-md px-1.5 align-middle font-medium", TOKEN_TONE[tone], className)}>
      <span aria-hidden="true" className="flex shrink-0">
        {icon}
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}

export function ThreadToken({ title, agent }: { title: string; agent: AgentId | undefined }) {
  return (
    <Token tone={agentTone(agent)} title={title} icon={<BrandLogo id={agentLogoId(agent ?? "claude")} size="sm" />}>
      {title}
    </Token>
  );
}
