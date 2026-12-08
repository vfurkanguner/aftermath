import type { AccountKind } from "@aftermath/contracts";
import { AsteriskIcon, CodeXmlIcon } from "lucide-react";
import { cn } from "@/lib/utils";

/*
 * The marks the composer shows instead of names: the agent's logo, and the account's avatar
 * (its initials on a colour picked from the name). Both are pictures only: the control that
 * holds one carries the name in its accessible text and tooltip.
 */

/** An agent's logo in a round chip. */
export function AgentMark({ kind, className }: { readonly kind: AccountKind | "codex"; readonly className?: string }) {
  return kind === "claude" ? (
    <span
      aria-hidden="true"
      data-agent-mark="claude"
      className={cn("flex size-6 shrink-0 items-center justify-center rounded-full bg-brand-claude-bg", className)}
    >
      <AsteriskIcon className="size-4 text-brand-claude" />
    </span>
  ) : (
    <span
      aria-hidden="true"
      data-agent-mark={kind}
      className={cn("flex size-6 shrink-0 items-center justify-center rounded-full bg-surface-2", className)}
    >
      <CodeXmlIcon className="size-3.5 text-text-muted" />
    </span>
  );
}

/** Up to two initials: the first letters of the first and last words ("Veyis Furkan Güner" → "VG"). */
export const initialsOf = (name: string): string => {
  // Words are runs of letters and digits: "Claude (default)" → "CD", "a.b@c" → "AB".
  const words = name.replace(/@.*$/, "").match(/[\p{L}\p{N}]+/gu) ?? [];
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1]! : "";
  return `${[...first][0] ?? ""}${[...last][0] ?? ""}`.toLocaleUpperCase();
};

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
