import type { AccountKind } from "@aftermath/contracts";
import { cn } from "@/lib/utils";
import { Icon } from "@/components/ui/icon";
import { initialsOf } from "@/components/ui/avatar";
import { AgentLogoMark } from "@/components/agent-logo";

/*
 * The marks the composer shows instead of names: the agent's logo, and the account's avatar
 * (its initials on a colour picked from the name). Both are pictures only: the control that
 * holds one carries the name in its accessible text and tooltip.
 */

/** An agent's logo in a round chip: Claude's on its brand tint, Codex's (OpenAI) and Antigravity's (Google AI) on `surface-2`. */
export function AgentMark({
  kind,
  className,
}: {
  readonly kind: AccountKind | "codex" | "antigravity";
  readonly className?: string;
}) {
  return kind === "claude" ? (
    <span
      aria-hidden="true"
      data-agent-mark="claude"
      className={cn("flex size-6 shrink-0 items-center justify-center rounded-full bg-brand-claude-bg", className)}
    >
      <Icon name="claude" className="text-brand-claude" />
    </span>
  ) : (
    <span
      aria-hidden="true"
      data-agent-mark={kind}
      className={cn("flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2", className)}
    >
      <AgentLogoMark agent={kind} size="sm" />
    </span>
  );
}

/** The shared `Avatar`'s initials (moved to `ui/avatar.tsx` in UI 8). */
export { initialsOf };

/** Calm fills, readable under white initials in both schemes (`--avatar-1`…`--avatar-7`, styles.css). */
const AVATAR_FILLS = [1, 2, 3, 4, 5, 6, 7].map((n) => `var(--avatar-${n})`);

const fillOf = (seed: string): string => {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)!) | 0;
  return AVATAR_FILLS[Math.abs(h) % AVATAR_FILLS.length]!;
};

/**
 * An account's avatar: its initials on a colour fixed by `seed` (the account id, so a rename keeps
 * it). The initials are drawn by CSS (`attr()`), so the control's text stays the account's name.
 */
export function AccountAvatar({ name, seed, className }: { readonly name: string; readonly seed: string; readonly className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="account-avatar"
      data-initials={initialsOf(name)}
      style={{ backgroundColor: fillOf(seed) }}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold tracking-wide text-avatar-fg before:content-[attr(data-initials)]",
        className,
      )}
    />
  );
}
