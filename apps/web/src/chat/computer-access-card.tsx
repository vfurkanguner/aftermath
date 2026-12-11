import { COMPUTER_ANSWER_ALLOW, COMPUTER_TIER_COPY, computerAccessApps, computerTierOf } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Switch } from "@/components/ui/switch";
import { respond } from "@/data/store";
import type { Decision, PartView } from "@/data/thread-view";
import { cn } from "@/lib/utils";

type ApprovalPart = Extract<PartView, { kind: "approval" }>;

const reasonOf = (input: unknown): string => {
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>)["reason"] : undefined;
  return typeof raw === "string" ? raw.slice(0, 300) : "";
};

/**
 * Computer use (card 2026-12-11): Claude asks to use named apps of this Mac. Each app is listed with
 * its tier (what Claude may do there) and its own switch, on by default; "Allow selected" grants only
 * the switched-on ones, for this chat, until revoked (Settings › Computer use). Never "always".
 */
export function ComputerAccessCard({ threadId, part, agentLabel }: { threadId: string; part: ApprovalPart; agentLabel: string }) {
  const apps = computerAccessApps(part.input);
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(() => new Set(apps.filter((a) => computerTierOf(a) !== null)));
  const reason = reasonOf(part.input);
  const answer = (decision: "approve" | "deny") =>
    void respond(
      threadId,
      part.requestId,
      decision,
      decision === "deny" ? undefined : Object.fromEntries(apps.map((a) => [a, allowed.has(a) ? COMPUTER_ANSWER_ALLOW : "deny"])),
    );
  return (
    <div data-testid="approval-card" data-computer="pending" className="flex shrink-0 flex-col gap-2.5 px-4 py-3 text-sm">
      <div className="flex items-start gap-2.5">
        <Icon name="monitor" aria-hidden="true" className="mt-0.5 shrink-0 text-warn" />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div data-testid="approval-title" data-tool={part.toolName} className="text-[12px] leading-5 text-text-muted">
            {agentLabel} wants to use {apps.length === 1 ? "an app" : `${apps.length} apps`} on this Mac
          </div>
          {reason === "" ? null : (
            <div data-testid="computer-access-reason" className="text-[12px] leading-5 text-text">
              {reason}
            </div>
          )}
        </div>
      </div>
      <ul className="flex flex-col gap-1.5 pl-7">
        {apps.map((app) => {
          const tier = computerTierOf(app);
          return (
            <li key={app} data-testid="computer-access-app" data-app={app} data-tier={tier ?? "never"} className="flex items-center gap-3">
              <Switch
                aria-label={`Allow ${app}`}
                data-testid="computer-access-toggle"
                disabled={tier === null}
                checked={tier !== null && allowed.has(app)}
                onCheckedChange={(on) =>
                  setAllowed((prev) => {
                    const next = new Set(prev);
                    if (on) next.add(app);
                    else next.delete(app);
                    return next;
                  })
                }
              />
              <span className="min-w-0 flex-1">
                <span className="font-mono text-[12px] text-text">{app}</span>
                <span className={cn("block text-[12px] leading-5", tier === null ? "text-danger" : "text-text-muted")}>
                  {tier === null ? "Never granted (it could change Claude's own access or read secrets)" : COMPUTER_TIER_COPY[tier]}
                </span>
              </span>
            </li>
          );
        })}
      </ul>
      <div className="flex items-center justify-end gap-1">
        <span className="mr-auto pl-7 text-[12px] text-text-muted">For this chat, until you revoke it in Settings › Computer use.</span>
        <Button data-testid="approval-deny" size="sm" variant="ghost" className="text-text-muted" onClick={() => answer("deny")}>
          <Icon name="close" size="auto" aria-hidden="true" />
          Deny
        </Button>
        <Button data-testid="approval-approve" size="sm" disabled={allowed.size === 0} onClick={() => answer("approve")}>
          <Icon name="check" size="auto" aria-hidden="true" />
          Allow selected
        </Button>
      </div>
    </div>
  );
}

/** The answered request in its turn: which apps were granted. */
export function ComputerAccessDecided({ part, decision }: { part: ApprovalPart; decision: Decision }) {
  const apps = computerAccessApps(part.input);
  const granted = decision === "approve" ? apps.filter((a) => (part.answers === null ? true : part.answers[a] === COMPUTER_ANSWER_ALLOW)) : [];
  const label = granted.length > 0 ? `Allowed ${granted.join(", ")}` : decision === "cancelled" ? "Cancelled" : "Denied";
  return (
    <div data-testid="approval-card" data-computer="decided" className="mb-4 flex items-start gap-2.5 text-[12px] leading-5 text-text-muted">
      <Icon name={granted.length > 0 ? "approve" : decision === "cancelled" ? "cancelled" : "deny"} aria-hidden="true" className={cn("mt-0.5 shrink-0", granted.length > 0 ? "text-ok" : "text-text-muted")} />
      <span data-testid="approval-decision" className="min-w-0 break-all">
        {label}
      </span>
    </div>
  );
}
