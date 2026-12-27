import { type CloudUsage, type Machine, MACHINES_COPY } from "@aftermath/contracts";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { call } from "@/data/connection";
import { CloudNotice } from "./cloud-notice";
import { CloudDialog } from "./cloud-package";
import { money, parseLimit, reachedLimit } from "./machine-words";

/*
 * What agents with an API key spent on models on the cloud hosts, and its limits
 * (Cloud-limit-*.dc.html): one line with a dialog behind it, and a banner across the top of
 * Machines while a limit holds new runs.
 */

const COPY = MACHINES_COPY.spend;
const PERIODS = ["daily", "weekly", "monthly"] as const;
type Period = (typeof PERIODS)[number];

const ownLimit = (usage: CloudUsage, p: Period) => usage.limits.find((l) => l.accountId === null && l.period === p);

/** `on`: there is a cloud host. The banner goes first on the page, the line under the package. */
export function useModelSpend(machines: readonly Machine[] | null): { readonly banner: React.ReactNode; readonly line: React.ReactNode } {
  const on = machines?.some((m) => m.kind === "cloud") ?? false;
  const [usage, setUsage] = useState<CloudUsage | null>(null);
  const [editing, setEditing] = useState(false);
  const load = useCallback(() => {
    void call((c) => c.GetCloudUsage({})).then((r) => setUsage(r.ok ? r.value : null));
  }, []);
  useEffect(() => {
    if (on) load();
  }, [on, load]);
  const reached = reachedLimit(machines ?? []);
  const change = (
    <Button size="compact" variant="secondary" data-testid="cloud-limit-change" onClick={() => setEditing(true)}>
      {usage !== null && usage.limits.some((l) => l.accountId === null) ? COPY.change : COPY.set}
    </Button>
  );
  if (!on || usage === null) return { banner: null, line: null };
  const monthly = ownLimit(usage, "monthly");
  const spent = money(Math.round(usage.total.usd * 100));
  const none = !usage.limits.some((l) => l.accountId === null);
  return {
    banner:
      reached === null ? null : (
        <CloudNotice data-testid="cloud-limit-banner" tone="warning" icon="quota" title={reached.title} note={reached.note}>
          {change}
        </CloudNotice>
      ),
    line: (
      <>
        <CloudNotice
          data-testid="cloud-spend"
          icon={<Icon name="quota" />}
          title={monthly === undefined ? COPY.month.replace("{spent}", spent) : COPY.monthOf.replace("{spent}", spent).replace("{limit}", money(monthly.limitUsd * 100))}
          note={none ? `${COPY.note} ${COPY.noLimit}` : COPY.note}
        >
          {change}
        </CloudNotice>
        <LimitDialog open={editing} usage={usage} onClose={() => setEditing(false)} onSaved={load} />
      </>
    ),
  };
}

function LimitDialog({ open, usage, onClose, onSaved }: { readonly open: boolean; readonly usage: CloudUsage; readonly onClose: () => void; readonly onSaved: () => void }) {
  const [draft, setDraft] = useState<Record<Period, string>>({ daily: "", weekly: "", monthly: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const now = (p: Period) => String(ownLimit(usage, p)?.limitUsd ?? "");
  useEffect(() => {
    if (!open) return;
    setDraft({ daily: now("daily"), weekly: now("weekly"), monthly: now("monthly") });
    setError(null);
  }, [open]);
  const save = async () => {
    setBusy(true);
    setError(null);
    for (const period of PERIODS) {
      const usd = parseLimit(draft[period]);
      if (usd === undefined || draft[period].trim() === now(period)) continue;
      const r = await call((c) => c.SetCloudLimit({ period, usd }));
      if (!r.ok) {
        setBusy(false);
        onSaved();
        return setError((r.error as { message?: string } | undefined)?.message?.trim() || COPY.failed);
      }
    }
    setBusy(false);
    onSaved();
    onClose();
  };
  const invalid = PERIODS.some((p) => parseLimit(draft[p]) === undefined);
  return (
    <CloudDialog
      data-testid="cloud-limit-dialog"
      open={open}
      onClose={onClose}
      title={COPY.title}
      note={COPY.explain}
      error={invalid ? COPY.invalid : error}
      footer={
        <>
          <span className="flex-1" />
          <Button size="sm" variant="secondary" onClick={onClose}>
            {COPY.cancel}
          </Button>
          <Button size="sm" data-testid="cloud-limit-save" disabled={busy || invalid} onClick={() => void save()}>
            {COPY.save}
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-3 gap-2.5">
        {PERIODS.map((p) => (
          <label key={p} className="flex flex-col gap-1.5 text-ui-sm text-text-muted">
            {COPY.periods[p]}
            <Input
              data-testid="cloud-limit-input"
              data-period={p}
              inputMode="decimal"
              placeholder={COPY.none}
              aria-invalid={parseLimit(draft[p]) === undefined}
              value={draft[p] === "" ? "" : `$${draft[p].replace(/^\$/, "")}`}
              onChange={(e) => setDraft((d) => ({ ...d, [p]: e.target.value.replace(/^\$/, "") }))}
            />
          </label>
        ))}
      </div>
    </CloudDialog>
  );
}
