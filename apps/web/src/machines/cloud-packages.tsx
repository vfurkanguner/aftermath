import { CLOUD_SIZES, type CloudBilling, type CloudOffer, type CloudSize, MACHINES_COPY, SIGN_IN_AGENTS } from "@aftermath/contracts";
import { AgentLogoMark } from "@/components/agent-logo";
import { cn } from "@/lib/utils";
import { hoursADay, money } from "./machine-words";

/*
 * The two packages side by side: what each gives (agents at once, hours a month) and costs. Picked
 * in the purchase window and in "Change package".
 */

const COPY = MACHINES_COPY.cloudBuy.pick;

export function CloudPackages({ offers, size, current, onPick }: { readonly offers: CloudBilling["offers"]; readonly size: CloudSize; readonly current?: CloudSize; readonly onPick: (size: CloudSize) => void }) {
  return (
    <div role="radiogroup" aria-label={MACHINES_COPY.cloudBuy.pay.package} className="grid grid-cols-2 gap-2.5">
      {CLOUD_SIZES.map((s) => (offers[s] === undefined ? null : <PackageCard key={s} size={s} offer={offers[s]} picked={s === size} mine={s === current} onPick={() => onPick(s)} />))}
    </div>
  );
}

function PackageCard({ size, offer, picked, mine, onPick }: { readonly size: CloudSize; readonly offer: CloudOffer; readonly picked: boolean; readonly mine: boolean; readonly onPick: () => void }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={picked}
      data-testid={`cloud-package-${size}`}
      onClick={onPick}
      className={cn(
        "flex flex-col rounded-card p-3.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        picked ? "bg-s3-fill ring-2 ring-text ring-inset" : "shadow-hairline hover:bg-s3-fill",
      )}
    >
      <span className="flex h-4.5 items-center justify-between text-ui-base font-semibold text-text">
        {COPY.sizes[size]}
        {mine ? (
          <span className="text-ui-sm font-normal text-text-muted">{MACHINES_COPY.package.changeDialog.now}</span>
        ) : (
          <span aria-hidden="true" className={cn("size-4 rounded-full", picked ? "border-5 border-text" : "shadow-check")} />
        )}
      </span>
      <span className="mt-1 flex items-baseline gap-1.5 text-ui-sm text-text-muted">
        <span className="text-ui-tile font-bold tracking-tight text-text">{money(offer.monthCents)}</span>
        {COPY.month}
      </span>
      <span aria-hidden="true" className="mt-3 mb-2 flex h-4 gap-1">
        {Array.from({ length: Math.min(8, offer.agents) }, (_, i) => (
          <AgentLogoMark key={i} agent={SIGN_IN_AGENTS[i % SIGN_IN_AGENTS.length]!} size="md" />
        ))}
      </span>
      <span className="text-ui-base font-semibold text-text">{COPY.agents.replace("{n}", String(offer.agents))}</span>
      <span className="mt-2 text-ui-base font-semibold text-text">{COPY.hoursMonth.replace("{n}", String(offer.hours))}</span>
      <span className="text-ui-sm text-text-muted">{COPY.everyDay.replace("{n}", String(hoursADay(offer)))}</span>
    </button>
  );
}
