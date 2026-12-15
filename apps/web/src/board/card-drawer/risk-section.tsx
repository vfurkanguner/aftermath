import { type CardRisk, RISK_LEVEL_LABELS, type RiskLevel } from "@aftermath/contracts";
import { useState } from "react";
import { cn } from "@/lib/utils";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { setCardRisk } from "@/data/board";
import { DetailRow } from "./detail-row";
import { raiseOptions, RISK_COPY } from "./risk-view";

/*
 * Risk policy (2026-12-12): the card's level, why it got it, and the owner's raise. The policy's
 * level comes from the project's `.aftermath-risk.json` files, read as the card's review starts;
 * the owner can raise it (never lower it below the policy's).
 */

const POLICY = "policy";

/** The level as words, a strict one in the warning colour (UI v2: the level, then "Raise"). */
const RISK_TEXT: Readonly<Record<RiskLevel, string>> = { light: "text-text", normal: "text-text", strict: "text-status-warning" };

export function RiskRow({ cardId, risk }: { cardId: string; risk: CardRisk | null }) {
  const [busy, setBusy] = useState(false);
  const level = risk?.level ?? null;
  const computed = risk?.computed ?? null;
  const raised = risk?.raised ?? null;
  // The raise itself stays offered (the policy's level may have caught up with it since).
  const options = raiseOptions(computed).concat(raised !== null && !raiseOptions(computed).includes(raised) ? [raised] : []);
  const onChange = (v: string) => {
    if (busy) return;
    setBusy(true);
    void setCardRisk(cardId, v === POLICY ? null : (v as RiskLevel)).finally(() => setBusy(false));
  };
  return (
    <DetailRow label={RISK_COPY.label} data-testid="drawer-meta-risk">
      <div className="flex w-full min-w-0 flex-col gap-1.5">
        <div className="flex min-h-4.5 min-w-0 flex-wrap items-center gap-2">
          {level !== null ? (
            <span
              title={RISK_COPY.path[level]}
              className={cn("inline-flex items-center gap-1.5", RISK_TEXT[level])}
              data-testid="drawer-risk-level"
              data-level={level}
            >
              {RISK_LEVEL_LABELS[level]}
            </span>
          ) : (
            <span className="text-ui-sm text-text-muted">{RISK_COPY.notRead}</span>
          )}
          {raised !== null ? (
            <span data-testid="drawer-risk-raised" className="text-ui-sm text-text-muted">
              {RISK_COPY.raisedByYou}
            </span>
          ) : null}
          {options.length > 0 ? (
            <span className="shrink-0">
              {/* A quiet "Raise" menu: its options name the level; the policy's undoes a raise. */}
              <Select value={raised ?? POLICY} disabled={busy} onValueChange={onChange}>
                <SelectTrigger
                  data-testid="drawer-risk-raise"
                  aria-label={RISK_COPY.raise}
                  size="sm"
                  className="h-6 gap-1 border-transparent bg-transparent px-1.5 text-ui-sm text-tint shadow-none hover:bg-surface-2 data-[size=sm]:h-6 dark:bg-transparent dark:hover:bg-surface-2 [&>svg:last-child]:hidden"
                >
                  {RISK_COPY.raiseButton}
                  <span className="sr-only">
                    <SelectValue />
                  </span>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={POLICY}>{RISK_COPY.policy(computed)}</SelectItem>
                  {options.map((l) => (
                    <SelectItem key={l} value={l}>
                      {RISK_COPY.raisedTo(l)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </span>
          ) : null}
        </div>
        {level !== null ? <span className="text-ui-sm text-text-muted">{RISK_COPY.path[level]}</span> : null}
        {risk !== null && risk.reasons.length > 0 ? (
          <ul data-testid="drawer-risk-reasons" className="flex flex-col gap-0.5 text-ui-sm text-text-muted">
            {risk.reasons.map((r) => (
              <li key={r} className="break-words">
                {r}
              </li>
            ))}
          </ul>
        ) : null}
        {risk?.ownerApproval === true && level === "strict" ? (
          <span className="text-ui-sm text-status-warning">{RISK_COPY.ownerApproval}</span>
        ) : null}
      </div>
    </DetailRow>
  );
}
