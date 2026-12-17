import type { AccountKind, DetectableAgent } from "@aftermath/contracts";
import { cn } from "@/lib/utils";
import { BrandLogo } from "./brand-logo";
import { type BrandLogoId, logoFor } from "./brand-logo-map";

/*
 * The coding agents' own logos (UI v2: real app logos, never letter tiles), from the shared logo
 * set (brand-logo.tsx): Claude, OpenAI for Codex, the Google AI mark for Gemini and Antigravity,
 * and Meta's mark for Muse.
 */

/** The logo an agent or account kind draws ("codex" → OpenAI). */
export const agentLogoId = (agent: string): BrandLogoId => logoFor(agent) ?? "claude";

/** An agent's logo alone, at an icon size (`sm` 14 px, `md` 16 px, `lg` 20 px); decorative. */
export function AgentLogoMark({
  agent,
  size = "lg",
  className,
}: {
  readonly agent: DetectableAgent | AccountKind;
  readonly size?: "sm" | "md" | "lg";
  readonly className?: string;
}) {
  return <BrandLogo id={agentLogoId(agent)} size={size} className={className} />;
}

/** An agent's logo on a 40 px rounded tile (UI v2 onboarding); decorative (the row names the agent). */
export function AgentLogo({ agent, className }: { readonly agent: DetectableAgent; readonly className?: string }) {
  return (
    <span aria-hidden="true" data-agent-logo={agent} className={cn("flex size-10 shrink-0 items-center justify-center rounded-lg bg-surface-2", className)}>
      <AgentLogoMark agent={agent} />
    </span>
  );
}
