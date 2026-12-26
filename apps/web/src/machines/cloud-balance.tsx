import { type CloudBilling, type CloudUsage, MACHINES_COPY } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cloudFailureText, money, parseLimit } from "./machine-words";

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
  const pay = (cents: number, autoMonthCents?: number) => {
    setBusy(true);
    setError(null);
    void call((c) => c.StartCloudTopUp({ cents, teamId, autoMonthCents })).then((r) => {
      setBusy(false);
      if (!r.ok) return setError(cloudFailureText(r.error, "pay"));
      window.open(r.value.url, "_blank", "noopener,noreferrer");
      setPaying({ since: Date.now(), from: billing?.balanceCents ?? 0 });
    });
  };
  /** Automatic top-up's monthly limit; null: off. */
  const setAuto = (monthCents: number | null) => {
    setBusy(true);
    setError(null);
    void call((c) => c.SetCloudAutoTopUp({ monthCents, teamId })).then((r) => {
      setBusy(false);
      if (!r.ok) return setError(cloudFailureText(r.error, "auto"));
      load();
    });
  };
  return { billing, paying: paying !== null, busy, error, pay, setAuto };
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

/** Adding by itself when the balance runs low: turned on by a payment that saves the card, off at once. */
function AutoTopUp({ state }: { readonly state: ReturnType<typeof useCloudBilling> }) {
  const { billing, busy, pay, setAuto } = state;
  const [draft, setDraft] = useState<string | null>(null);
  const auto = billing?.auto;
  if (billing === null || auto == null || !billing.canPay) return null;
  const copy = MACHINES_COPY.balance.auto;
  const on = auto.monthCents !== null;
  const usd = draft === null ? null : parseLimit(draft);
  const limit = typeof usd === "number" && usd * 100 >= auto.cents && usd <= 2000 ? Math.round(usd * 100) : null;
  return (
    <>
      <ListItem
        className={ROW}
        title={copy.title.replace("{amount}", money(auto.cents))}
        meta={auto.monthCents === null ? copy.off : copy.on.replace("{limit}", money(auto.monthCents))}
        trailing={
          <span className="flex items-center gap-2">
            {on && draft === null ? (
              <Button type="button" size="sm" variant="quiet" data-testid="cloud-auto-change" disabled={busy} onClick={() => setDraft(String(auto.monthCents! / 100))}>
                {copy.change}
              </Button>
            ) : null}
            <Switch
              data-testid="cloud-auto-switch"
              aria-label={copy.title.replace("{amount}", money(auto.cents))}
              checked={on || draft !== null}
              disabled={busy}
              onCheckedChange={(next) => {
                setDraft(next ? "100" : null);
                if (!next && on) setAuto(null);
              }}
            />
          </span>
        }
      />
      {draft === null ? null : (
        <form
          data-testid="cloud-auto-form"
          className="flex flex-col gap-2.5 px-3.5 py-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (limit === null) return;
            if (on) setAuto(limit);
            else pay(auto.cents, limit);
            setDraft(null);
          }}
        >
          <label className="flex items-center gap-4">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base text-text">{copy.limit}</span>
              <span className="text-ui-sm text-text-muted">{copy.range.replace("{amount}", money(auto.cents))}</span>
            </span>
            <Input data-testid="cloud-auto-limit" inputMode="decimal" className="w-28 rounded-lg font-mono" aria-invalid={limit === null} value={draft} onChange={(e) => setDraft(e.target.value)} />
          </label>
          {on ? null : <span className="text-ui-sm text-text-muted">{copy.explain.replace("{amount}", money(auto.cents))}</span>}
          <span className="flex justify-end gap-2">
            <Button type="button" size="sm" variant="quiet" onClick={() => setDraft(null)}>
              {copy.cancel}
            </Button>
            <Button type="submit" size="sm" variant="secondary" data-testid="cloud-auto-submit" disabled={busy || limit === null}>
              {on ? copy.save : copy.pay}
            </Button>
          </span>
        </form>
      )}
    </>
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
      <AutoTopUp state={state} />
      <div className="px-3.5 py-3">
        <TopUpButtons state={state} />
      </div>
    </Section>
  );
}
