import type { OutsideKind } from "@aftermath/contracts";
import { AgentLogoMark } from "@/components/agent-logo";
import { Icon, type IconName } from "@/components/ui/icon";

const ICON: Record<Exclude<OutsideKind, "claude-code" | "codex">, IconName> = { cursor: "select", terminal: "terminal", other: "more" };

/** An outside agent's own mark; decorative (its name is beside it). */
export function OutsideIcon({ kind, size = "md" }: { readonly kind: OutsideKind; readonly size?: "sm" | "md" | "lg" }) {
  if (kind === "claude-code" || kind === "codex") return <AgentLogoMark agent={kind === "codex" ? "codex" : "claude"} size={size} />;
  return <Icon name={ICON[kind]} size={size} aria-hidden="true" />;
}
