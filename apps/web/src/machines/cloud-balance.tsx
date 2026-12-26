import { type CloudBilling, type CloudUsage, MACHINES_COPY } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { call } from "@/data/connection";
import { cloudFailureText, money } from "./machine-words";

/** While a payment page is open the balance is read again this often, for this long. */
const PAYING_MS = 4_000;
const PAYING_FOR_MS = 15 * 60_000;

/**
 * The prepaid cloud balance, a team's with `teamId` (null: not available here), read again when the window is looked at.
 * `pay` opens a payment page in the browser; the balance is then followed until the money is there.
 */
export const useCloudBilling = (teamId?: string) => {
  const [billing, setBilling] = useState<CloudBilling | null>(null);
  const [paying, setPaying] = useState<{ readonly since: number; readonly from: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  const load = useCallback(() => {
    void call((c) => c.GetCloudBilling({ teamId })).then((r) => {
      if (alive.current && r.ok) setBilling(r.value);
    });
  }, [teamId]);
  useEffect(() => {
    alive.current = true;
    load();
    window.addEventListener("focus", load);
    return () => {
      alive.current = false;
      window.removeEventListener("focus", load);
    };
  }, [load]);
  useEffect(() => {
    if (paying === null) return;
    const timer = setInterval(() => (Date.now() - paying.since > PAYING_FOR_MS ? setPaying(null) : load()), PAYING_MS);
    return () => clearInterval(timer);
  }, [paying, load]);
  const balance = billing?.balanceCents;
  useEffect(() => {
    if (paying === null || balance === undefined || balance <= paying.from) return;
    pushNoticeToast(MACHINES_COPY.balance.added.replace("{amount}", money(balance - paying.from)), "done");
    setPaying(null);
  }, [balance, paying]);
  const pay = (cents: number) => {
    setBusy(true);
    setError(null);
    void call((c) => c.StartCloudTopUp({ cents, teamId })).then((r) => {
      setBusy(false);
      if (!r.ok) return setError(cloudFailureText(r.error, "pay"));
      window.open(r.value.url, "_blank", "noopener,noreferrer");
      setPaying({ since: Date.now(), from: billing?.balanceCents ?? 0 });
    });
  };
  return { billing, paying: paying !== null, busy, error, pay };
};

/** The amounts to add, and what happens after one is chosen. */
export function TopUpButtons({ state }: { readonly state: ReturnType<typeof useCloudBilling> }) {
  const { billing, paying, busy, error, pay } = state;
  if (billing === null) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {billing.canPay ? (
        <div className="flex flex-wrap gap-2">
          {billing.topUp.choices.map((cents) => (
            <Button key={cents} type="button" size="sm" variant="secondary" data-testid="cloud-topup" data-cents={cents} disabled={busy} onClick={() => pay(cents)}>
              {MACHINES_COPY.balance.addAmount.replace("{amount}", money(cents))}
            </Button>
          ))}
        </div>
      ) : (
        <span className="text-ui-sm text-text-muted">{MACHINES_COPY.balance.askPayer}</span>
      )}
      {paying ? (
        <span role="status" data-testid="cloud-topup-opened" className="text-ui-sm text-text-muted">
          {MACHINES_COPY.balance.opened}
        </span>
      ) : null}
      {error === null ? null : (
        <span role="alert" data-testid="cloud-topup-error" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </div>
  );
}

const ROW = "min-h-12 rounded-none px-3.5 py-2.5";

/** Settings → Machines: the balance, what this month took from it, and adding to it (a team's own with `teamId`: its machines are paid from there). Nothing where cloud machines are free. */
export function CloudBalanceSection({ teamId }: { readonly teamId?: string }) {
  const state = useCloudBilling(teamId);
  const [charges, setCharges] = useState<CloudUsage["charges"]>(undefined);
  const balance = state.billing?.balanceCents;
  useEffect(() => {
    // Usage is read for the account only.
    if (teamId !== undefined) return;
    void call((c) => c.GetCloudUsage({})).then((r) => setCharges(r.ok ? r.value?.charges : undefined));
  }, [balance, teamId]);
  if (state.billing === null || !state.billing.on) return null;
  const copy = MACHINES_COPY.balance;
  const sum = (key: "hours" | "diskCents") => (charges?.hosts ?? []).reduce((n, h) => n + h[key], 0);
  return (
    <Section
      data-testid="cloud-balance"
      data-team={teamId}
      title={state.billing.teamName == null ? copy.title : copy.teamTitle.replace("{team}", state.billing.teamName)}
      description={copy.note}>
      <ListItem
        className={ROW}
        title={copy.left}
        trailing={
          <span data-testid="cloud-balance-amount" className="font-semibold text-text tabular-nums">
            {money(state.billing.balanceCents)}
          </span>
        }
      />
      {charges === undefined ? null : (
        <ListItem
          className={ROW}
          title={copy.month}
          meta={copy.monthDetail.replace("{hours}", String(sum("hours"))).replace("{disk}", money(sum("diskCents")))}
          trailing={
            <span data-testid="cloud-balance-month" className="text-text tabular-nums">
              {money(charges.cents)}
            </span>
          }
        />
      )}
      <div className="px-3.5 py-3">
        <TopUpButtons state={state} />
      </div>
    </Section>
  );
}
