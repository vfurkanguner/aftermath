import { MACHINES_COPY } from "@aftermath/contracts";
import { Button } from "@/components/ui/button";
import { cloudOffered, useCloudBilling } from "./cloud-billing";
import { CloudMini } from "./cloud-scene";
import { openCloudWindow } from "./cloud-setup";
import { money } from "./machine-words";

/** "From $20 a month"; null where nothing is sold. */
export const useCloudFrom = (on = true): string | null => {
  const offers = useCloudBilling(undefined, false, on)?.offers;
  const cents = [offers?.standard?.monthCents, offers?.large?.monthCents].filter((c) => c !== undefined);
  return cents.length === 0 ? null : MACHINES_COPY.cloudBuy.from.replace("{price}", money(Math.min(...cents)));
};

/** Aftermath Cloud, before the first host: what it does and the button that gets it (Machines, setup). */
export function CloudPromo() {
  const from = useCloudFrom();
  const offered = cloudOffered(useCloudBilling());
  const copy = MACHINES_COPY.cloudBuy;
  if (!offered) return null;
  return (
    <div data-testid="cloud-promo" className="flex overflow-hidden rounded-card border border-sidebar-line bg-surface">
      <CloudMini />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1 px-4.5 py-4 text-ui-sm text-text-muted">
        <span className="font-medium">{copy.eyebrow}</span>
        <span className="text-ui-md font-semibold text-text">{copy.promo.title}</span>
        <span>{copy.promo.note}</span>
        <span className="mt-2 flex items-center gap-3">
          <Button size="sm" data-testid="cloud-add" onClick={() => openCloudWindow()}>
            {copy.promo.add}
          </Button>
          {from === null ? null : <span data-testid="cloud-from">{from}</span>}
        </span>
      </div>
    </div>
  );
}
