import { type CloudBilling, type CloudOffer, type CloudPackage, type CloudPackageChange, type CloudSize, MACHINES_COPY } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { AftermathMark } from "@/chat/aftermath-mark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, dialogPanel } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Progress } from "@/components/ui/progress";
import { SectionGroup } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { reloadCloudBilling, useCloudBilling } from "./cloud-billing";
import { CloudNotice } from "./cloud-notice";
import { CloudPackages } from "./cloud-packages";
import { openCloudWindow } from "./cloud-setup";
import { autoAddLine, cloudFailureText, dayOf, daysFor, hoursLeftText, money, packageLine } from "./machine-words";

/*
 * Settings › Machines: the package someone has (Cloud-balance-*.dc.html): the hours left this
 * month, adding to them, changing or ending it, and what its card or a payment needs.
 */

const COPY = MACHINES_COPY.package;
/** After a package ends its host's files are kept this long. */
const KEPT_S = 30 * 24 * 60 * 60;

/** Makes one change and says how it went; opens the browser when a payment is finished there. */
export function useChangePackage(teamId?: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (packageId: string, what: CloudPackageChange, done?: string, after?: () => void) => {
    setBusy(true);
    setError(null);
    void call((c) => c.ChangeCloudPackage({ packageId, change: what })).then((r) => {
      setBusy(false);
      reloadCloudBilling(teamId);
      if (!r.ok) return setError(cloudFailureText(r.error));
      if (r.value.outcome === "declined") return setError(COPY.declined);
      if (r.value.url !== null) window.open(r.value.url, "_blank", "noopener,noreferrer");
      else if (r.value.outcome === "paid" && done !== undefined) pushNoticeToast(done, "done");
      after?.();
    });
  };
  return { busy, error, change, clear: () => setError(null) };
}

/** Every package of the account, or of a team with `teamId`. Nothing where nothing is sold or bought. */
export function CloudPackageSections({ teamId }: { readonly teamId?: string }) {
  const billing = useCloudBilling(teamId);
  if (billing == null || !billing.on) return null;
  return billing.packages.map((p) => <CloudPackageSection key={p.id} billing={billing} pack={p} teamId={teamId} />);
}

function CloudPackageSection({ billing, pack, teamId }: { readonly billing: CloudBilling; readonly pack: CloudPackage; readonly teamId: string | undefined }) {
  const [asking, setAsking] = useState<"hours" | "size" | "cancel" | null>(null);
  const auto = useChangePackage(teamId);
  const offer = billing.offers[pack.size];
  if (offer === undefined) return null;
  const day = dayOf(pack.renewsAt);
  const empty = pack.active && pack.hoursLeft <= 0 && !pack.free;
  const title = billing.teamName == null ? COPY.title : COPY.teamTitle.replace("{team}", billing.teamName);
  const more = pack.hoursLeft > offer.hours;
  const agents = String(offer.agents);
  return (
    <section data-testid="cloud-package" data-team={teamId} data-size={pack.size} data-active={pack.active ? "true" : "false"} aria-label={title} className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.75">
        <h3 className="flex items-center gap-2 text-ui-base font-semibold text-text">
          <AftermathMark className="w-4" />
          {title}
        </h3>
        <p data-testid="cloud-package-line" className="text-ui-sm text-text-muted">
          {packageLine(billing, pack)}
        </p>
      </div>
      <SectionGroup>
        <div className="flex items-center gap-2 px-4 pt-4 pb-3.5">
          <div className="flex min-w-0 flex-1 flex-col">
            <span data-testid="cloud-hours-left" className="text-ui-tile font-bold tracking-tight text-text tabular-nums">
              {hoursLeftText(pack.hoursLeft)}
            </span>
            <span className="text-ui-sm text-text-muted">
              {(more ? COPY.added.replace("{n}", String(Math.floor(pack.hoursLeft - offer.hours))) : COPY.of.replace("{n}", String(offer.hours))).replace("{agents}", agents)}
            </span>
          </div>
          {!billing.canPay ? null : !pack.active ? (
            <>
              {/* Its card is still asked for the month that was not paid. */}
              {pack.pastDue ? (
                <Button size="sm" variant="quiet" data-testid="cloud-cancel-unpaid" onClick={() => setAsking("cancel")}>
                  {COPY.cancelDialog.action}
                </Button>
              ) : null}
              <Button size="sm" data-testid="cloud-buy-again" onClick={() => openCloudWindow(pack.hostId === null ? {} : { forHost: { id: pack.hostId, teamId } })}>
                {COPY.buyAgain}
              </Button>
            </>
          ) : (
            <>
              <Button size="sm" variant="quiet" data-testid="cloud-change-package" onClick={() => setAsking("size")}>
                {COPY.change}
              </Button>
              {pack.adds.length === 0 ? null : (
                <Button size="sm" variant={empty ? "primary" : "secondary"} data-testid="cloud-add-hours" onClick={() => setAsking("hours")}>
                  {COPY.add}
                </Button>
              )}
            </>
          )}
        </div>
        <Progress value={Math.max(0, pack.hoursLeft)} max={Math.max(offer.hours, pack.hoursLeft)} tone="neutral" aria-label={hoursLeftText(pack.hoursLeft)} className="mx-4 mb-3.5 w-auto [&>*]:bg-text" />
        <PackageNews billing={billing} pack={pack} offer={offer} empty={empty} day={day} teamId={teamId} />
        {!pack.active ? null : !billing.canPay ? (
          <div className="flex flex-col border-t border-sidebar-line px-3.5 py-3 text-ui-base text-text">
            {COPY.askTitle}
            <span className="text-ui-sm text-text-muted">{COPY.ask}</span>
          </div>
        ) : pack.autoAdd === null ? null : (
          <label className="flex items-center gap-4 border-t border-sidebar-line px-3.5 py-3 text-ui-base text-text">
            <span className="flex min-w-0 flex-1 flex-col">
              {COPY.auto}
              <span className="text-ui-sm text-text-muted">{pack.free ? COPY.free.replace("{max}", money(offer.maxCents)).replace("{date}", day) : pack.autoAdd ? autoAddLine(COPY.autoOn, offer) : COPY.autoOff}</span>
              {auto.error === null ? null : (
                <span role="alert" className="text-ui-sm text-status-danger">
                  {auto.error}
                </span>
              )}
            </span>
            <Switch data-testid="cloud-auto-add" aria-label={COPY.auto} checked={pack.autoAdd} disabled={auto.busy} onCheckedChange={(on) => auto.change(pack.id, { kind: "auto", on })} />
          </label>
        )}
      </SectionGroup>
      <AddHoursDialog open={asking === "hours"} pack={pack} offer={offer} teamId={teamId} onClose={() => setAsking(null)} />
      <ChangePackageDialog open={asking === "size"} billing={billing} pack={pack} teamId={teamId} onClose={() => setAsking(null)} onCancel={() => setAsking("cancel")} />
      <CancelPackageDialog open={asking === "cancel"} pack={pack} teamId={teamId} onClose={() => setAsking(null)} />
    </section>
  );
}

/** What needs doing: a payment to finish, a card that was refused, or no hours left. One at a time. */
function PackageNews({ billing, pack, offer, empty, day, teamId }: { readonly billing: CloudBilling; readonly pack: CloudPackage; readonly offer: CloudOffer; readonly empty: boolean; readonly day: string; readonly teamId: string | undefined }) {
  const card = useChangePackage(teamId);
  const price = money(offer.addCents);
  const at = "mx-2.5 mb-2.5";
  const { paying } = pack;
  if (paying !== null && paying.url !== null && billing.canPay) {
    return (
      <CloudNotice
        data-testid="cloud-paying"
        tone="warning"
        className={at}
        title={COPY.paying.replace("{price}", money(paying.cents))}
        note={paying.kind === "change" ? COPY.payingChange : COPY.payingHours.replace("{n}", String(paying.hours))}
      >
        <Button size="compact" variant="secondary" data-testid="cloud-paying-open" onClick={() => window.open(paying.url!, "_blank", "noopener,noreferrer")}>
          {COPY.openAgain}
        </Button>
      </CloudNotice>
    );
  }
  if ((pack.cardRefused || pack.pastDue) && billing.canPay) {
    return (
      <CloudNotice
        data-testid="cloud-declined"
        tone="danger"
        className={at}
        title={COPY.declined}
        note={card.error ?? (pack.pastDue ? COPY.declinedMonth.replace("{price}", money(offer.monthCents)) : COPY.declinedHours.replace("{n}", String(offer.addHours)).replace("{price}", price))}
      >
        <Button size="compact" variant="secondary" data-testid="cloud-update-card" disabled={card.busy} onClick={() => card.change(pack.id, { kind: "card" })}>
          {COPY.updateCard}
        </Button>
      </CloudNotice>
    );
  }
  if (!empty) return null;
  return <CloudNotice data-testid="cloud-empty" tone="warning" className={at} title={COPY.asleep} note={(billing.canPay ? COPY.asleepNote : COPY.asleepAsk).replace("{date}", day)} />;
}

/** A small question: a title with a line under it, what it asks, and its buttons. */
export function CloudDialog({
  open,
  onClose,
  title,
  note,
  error,
  footer,
  children,
  ...props
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title: string;
  readonly note: string;
  readonly error?: string | null;
  readonly footer: ReactNode;
  readonly children: ReactNode;
  readonly "data-testid": string;
}) {
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? undefined : onClose())}>
      <DialogContent {...props} className={cn(dialogPanel, "overflow-hidden p-0 sm:max-w-130")}>
        <header className="flex flex-col gap-1 px-6 pt-5 pb-5">
          <DialogTitle className="text-ui-dialog font-bold">{title}</DialogTitle>
          <DialogDescription className="text-ui-base text-text-muted">{note}</DialogDescription>
        </header>
        <div className="flex flex-col gap-3 px-6 pb-6">
          {children}
          {error == null ? null : (
            <span role="alert" data-testid="cloud-dialog-error" className="text-ui-sm text-status-danger">
              {error}
            </span>
          )}
        </div>
        <footer className="flex items-center gap-2 border-t border-sidebar-line py-3.5 pr-5 pl-6">{footer}</footer>
      </DialogContent>
    </Dialog>
  );
}

export function AddHoursDialog({ open, pack, offer, teamId, onClose }: { readonly open: boolean; readonly pack: CloudPackage; readonly offer: CloudOffer; readonly teamId: string | undefined; readonly onClose: () => void }) {
  const copy = COPY.addDialog;
  const [picked, setPicked] = useState(0);
  const { busy, error, change, clear } = useChangePackage(teamId);
  useEffect(() => {
    if (open) {
      setPicked(0);
      clear();
    }
  }, [open]);
  const add = pack.adds[Math.min(picked, pack.adds.length - 1)];
  const said = (n: number) => String(n);
  return (
    <CloudDialog
      data-testid="cloud-add-hours-dialog"
      open={open && add !== undefined}
      onClose={onClose}
      title={copy.title}
      note={copy.note}
      error={error}
      footer={
        <>
          <span className="flex-1 text-ui-sm text-text-muted">{pack.cardLast4 === null ? null : copy.card.replace("{last4}", pack.cardLast4)}</span>
          <Button size="sm" variant="secondary" onClick={onClose}>
            {copy.cancel}
          </Button>
          <Button size="sm" data-testid="cloud-add-hours-confirm" disabled={busy || add === undefined} onClick={() => add && change(pack.id, { kind: "hours", hours: add.hours }, COPY.hoursAdded.replace("{n}", said(add.hours)), onClose)}>
            {add === undefined ? copy.title : copy.action.replace("{n}", said(add.hours)).replace("{price}", money(add.cents))}
          </Button>
        </>
      }
    >
      <div role="radiogroup" aria-label={copy.title} className="flex flex-col divide-y divide-sidebar-line overflow-hidden rounded-card shadow-hairline">
        {pack.adds.map((a, i) => (
          <button key={a.hours} type="button" role="radio" aria-checked={i === picked} data-testid="cloud-hours-choice" data-hours={a.hours} onClick={() => setPicked(i)} className={cn("flex items-center gap-3 px-4 py-3.25 text-left outline-none focus-visible:bg-s3-fill-2", i === picked ? "bg-s3-fill" : "hover:bg-s3-fill")}>
            <span aria-hidden="true" className={cn("size-4 shrink-0 rounded-full", i === picked ? "border-5 border-text" : "shadow-check")} />
            <span className="flex flex-1 flex-col text-ui-base font-semibold text-text">
              {copy.hours.replace("{n}", said(a.hours))}
              <span className="text-ui-sm font-normal text-text-muted">{copy.days.replace("{n}", said(daysFor(a.hours, offer)))}</span>
            </span>
            <span className="text-ui-md font-semibold text-text tabular-nums">{money(a.cents)}</span>
          </button>
        ))}
      </div>
    </CloudDialog>
  );
}

function ChangePackageDialog({ open, billing, pack, teamId, onClose, onCancel }: { readonly open: boolean; readonly billing: CloudBilling; readonly pack: CloudPackage; readonly teamId: string | undefined; readonly onClose: () => void; readonly onCancel: () => void }) {
  const copy = COPY.changeDialog;
  const other: CloudSize = pack.size === "standard" ? "large" : "standard";
  // The package from next month, when a smaller one waits: picking the one in use keeps it.
  const next = pack.nextSize ?? pack.size;
  const [size, setSize] = useState<CloudSize>(other);
  const { busy, error, change, clear } = useChangePackage(teamId);
  useEffect(() => {
    if (open) {
      setSize(next === pack.size && billing.offers[other] !== undefined ? other : pack.size);
      clear();
    }
  }, [open]);
  const mine = billing.offers[pack.size];
  const offer = billing.offers[size];
  const day = dayOf(pack.renewsAt);
  const now = (offer?.monthCents ?? 0) - (mine?.monthCents ?? 0);
  const bigger = now > 0;
  const same = size === next;
  const name = COPY.sizes[size];
  return (
    <CloudDialog
      data-testid="cloud-change-dialog"
      open={open}
      onClose={onClose}
      title={copy.title}
      note={copy.stay.replace("{n}", String(Math.max(0, Math.ceil(pack.hoursLeft))))}
      error={error}
      footer={
        <>
          <Button size="sm" variant="quiet" data-testid="cloud-cancel-package" onClick={() => (pack.cancels ? change(pack.id, { kind: "cancel", cancel: false }, COPY.cancelDialog.kept.replace("{date}", day), onClose) : onCancel())}>
            {pack.cancels ? COPY.keep : copy.cancelPackage}
          </Button>
          <span className="flex-1" />
          <Button size="sm" variant="secondary" onClick={onClose}>
            {copy.notNow}
          </Button>
          <Button
            size="sm"
            data-testid="cloud-change-confirm"
            disabled={busy || same || pack.cancels}
            onClick={() => change(pack.id, { kind: "size", size }, (bigger ? COPY.changed : size === pack.size ? COPY.cancelDialog.kept : COPY.changesLater).replace("{size}", name).replace("{date}", day), onClose)}
          >
            {copy.action.replace("{size}", name)}
          </Button>
        </>
      }
    >
      <CloudPackages offers={billing.offers} size={size} current={pack.size} onPick={setSize} />
      {same || offer === undefined || size === pack.size ? null : (
        <div data-testid="cloud-change-price" className="flex items-center gap-4 pt-1 text-ui-base text-text">
          <span className="flex flex-1 flex-col">
            {bigger ? copy.difference : copy.later.replace("{date}", day)}
            <span className="text-ui-sm text-text-muted">{bigger ? copy.then.replace("{price}", money(offer.monthCents)).replace("{date}", day) : copy.laterNote.replace("{price}", money(offer.monthCents)).replace("{size}", COPY.sizes[pack.size])}</span>
          </span>
          {bigger ? <span className="text-ui-lg font-bold tabular-nums">{money(now)}</span> : null}
        </div>
      )}
    </CloudDialog>
  );
}

function CancelPackageDialog({ open, pack, teamId, onClose }: { readonly open: boolean; readonly pack: CloudPackage; readonly teamId: string | undefined; readonly onClose: () => void }) {
  const copy = COPY.cancelDialog;
  const { busy, error, change, clear } = useChangePackage(teamId);
  useEffect(() => {
    if (open) clear();
  }, [open]);
  const day = dayOf(pack.renewsAt);
  const unpaid = pack.pastDue;
  const steps: readonly { readonly icon: IconName; readonly day: string; readonly text: string }[] = [
    { icon: "sleep", day: unpaid ? copy.unpaid.now : day, text: copy.sleeps },
    { icon: "delete", day: dayOf((unpaid ? Date.now() / 1000 : pack.renewsAt) + KEPT_S), text: copy.deleted },
  ];
  return (
    <CloudDialog
      data-testid="cloud-cancel-dialog"
      open={open}
      onClose={onClose}
      title={copy.title}
      note={unpaid ? copy.unpaid.note : copy.note.replace("{date}", day)}
      error={error}
      footer={
        <>
          <span className="flex-1" />
          <Button size="sm" variant="secondary" data-testid="cloud-cancel-confirm" disabled={busy} onClick={() => change(pack.id, { kind: "cancel", cancel: true }, unpaid ? copy.unpaid.done : copy.done.replace("{date}", day), onClose)}>
            {copy.action}
          </Button>
          <Button size="sm" onClick={onClose}>
            {copy.keep}
          </Button>
        </>
      }
    >
      <ul className="flex flex-col divide-y divide-sidebar-line rounded-card shadow-hairline">
        {steps.map((s) => (
          <li key={s.icon} className="flex items-center gap-3 px-3.5 py-3">
            <Icon name={s.icon} />
            <span className="flex flex-col text-ui-base text-text">
              {s.day}
              <span className="text-ui-sm text-text-muted">{s.text}</span>
            </span>
          </li>
        ))}
      </ul>
    </CloudDialog>
  );
}
