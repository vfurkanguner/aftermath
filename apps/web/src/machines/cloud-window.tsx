import { type CloudBilling, type CloudSize, MACHINES_COPY, SIGN_IN_AGENTS, type SignInAgent } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { openSettingsTab } from "@/settings/settings-store";
import { reloadCloudBilling, useCloudBilling } from "./cloud-billing";
import { CloudNotice } from "./cloud-notice";
import { CloudPackages } from "./cloud-packages";
import { CloudScene, CloudSceneNow } from "./cloud-scene";
import { type CloudAsk, type CloudBought, type CloudSetup, closeCloudWindow, setCloudBought, useCloudFollow, useCloudWindow } from "./cloud-setup";
import { useConnectAgents } from "./connect-agents";
import { autoAddLine, cloudFailureText, money } from "./machine-words";

/*
 * Aftermath Cloud's one window (Cloud-composer-*.dc.html): pick a package, pay in the browser, the
 * host starts, connect your agents, start. Opened from the composer, Machines and setup alike, and
 * reopened where it was left.
 */

const COPY = MACHINES_COPY.cloudBuy;
/** A first start takes about this long; the bar never claims more than this share of it. */
const START_MS = 75_000;
const SHARE_MAX = 92;

/** Mounted once by the app: follows a purchase and shows the window over whatever asked for it. */
export function CloudWindowHost() {
  const setup = useCloudFollow();
  const { open } = useCloudWindow();
  return <Dialog open={open} onOpenChange={(o) => (o ? undefined : closeCloudWindow())}>{open ? <CloudWindow setup={setup} /> : null}</Dialog>;
}

function CloudWindow({ setup }: { readonly setup: CloudSetup }) {
  const { bought, ask, forHost } = useCloudWindow();
  const [size, setSize] = useState<CloudSize>(bought?.size ?? "standard");
  const billing = useCloudBilling(bought?.teamId ?? forHost?.teamId);
  const agents = billing?.offers[size]?.agents ?? (size === "large" ? 8 : 4);
  const { stage } = setup;
  // A host that was there before: its own package says its size, when this account can see it.
  const had = bought !== null && bought.purchase === null ? billing?.packages.find((p) => p.hostId === bought.hostId) : undefined;
  const places = bought === null || bought.purchase !== null ? agents : had === undefined ? null : (billing?.offers[had.size]?.agents ?? null);
  return (
    <DialogContent data-testid="cloud-window" data-step={stage} className="cloud-window gap-0 rounded-bubble border-sidebar-line bg-bg p-0 sm:max-w-230">
      {stage === "pick" ? (
        <CloudScene agents={agents} project={ask?.project ?? undefined} />
      ) : (
        <CloudSceneNow stage={stage === "ready" && !answers(ask, setup) ? "agents" : stage} agents={places} project={ask?.project ?? null} text={ask?.text ?? ""} agent={answererOf(ask, setup)} />
      )}
      <div className="flex min-w-0 flex-col px-9 pt-9 pb-7">
        <span className="text-ui-base font-semibold text-text-muted">{COPY.eyebrow}</span>
        {stage === "pick" ? (
          <PickStep billing={billing} size={size} onSize={setSize} />
        ) : stage === "pay" ? (
          <PayStep billing={billing} bought={bought!} />
        ) : stage === "start" || stage === "failed" ? (
          <StartStep setup={setup} bought={bought!} billing={billing} />
        ) : (
          <AgentsStep setup={setup} />
        )}
      </div>
    </DialogContent>
  );
}

/** Whether an agent that may take the waiting message is connected there. */
const signedInOn = (setup: CloudSetup): readonly SignInAgent[] => (setup.agents ?? []).filter((a) => a.signedIn === true).map((a) => a.agent);
const answers = (ask: CloudAsk | null, setup: CloudSetup): boolean => setup.stage === "ready" && (ask?.agent === undefined || signedInOn(setup).includes(ask.agent));

/** Who the waiting message is for: the agent it was written to, or once another one can start it, that one. */
const answererOf = (ask: CloudAsk | null, setup: CloudSetup): SignInAgent | undefined => {
  const wanted = ask?.agent ?? ask?.wants;
  const signedIn = signedInOn(setup);
  return wanted !== undefined && answers(ask, setup) && !signedIn.includes(wanted) ? SIGN_IN_AGENTS.find((a) => signedIn.includes(a)) : wanted;
};

function StepHead({ title, note }: { readonly title: ReactNode; readonly note?: string }) {
  return (
    <>
      <DialogTitle className="mt-1.5 text-ui-tile font-bold tracking-tight text-balance text-text">{title}</DialogTitle>
      {note === undefined ? null : <DialogDescription className="mt-2.5 text-ui-md text-text-muted">{note}</DialogDescription>}
    </>
  );
}

/** The step's one wide button. */
function StepButton({ className, ...props }: React.ComponentProps<typeof Button>) {
  return <Button type="button" className={cn("h-10.5 w-full rounded-lg text-ui-md font-semibold", className)} {...props} />;
}

const Fine = ({ children }: { readonly children: ReactNode }) => <p className="mt-3 text-center text-ui-sm text-text-muted">{children}</p>;

function PickStep({ billing, size, onSize }: { readonly billing: CloudBilling | null | undefined; readonly size: CloudSize; readonly onSize: (s: CloudSize) => void }) {
  const { forHost } = useCloudWindow();
  const [auto, setAuto] = useState(true);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<{ readonly title: string; readonly note: string } | null>(null);
  const copy = COPY.pick;
  const sold = billing?.on === true;
  const offer = billing?.offers[size];
  const full = billing != null && forHost === null && billing.hosts >= billing.hostsMax;
  const problem =
    billing === null
      ? copy.unavailable
      : full
        ? { title: copy.full.title.replace("{n}", String(billing.hosts)), note: copy.full.note }
        : sold && !billing.canPay
          ? copy.askOwner
          : null;
  const begin = () => {
    setBusy(true);
    setFailed(null);
    const at = Date.now();
    const done = (bought: CloudBought) => {
      setCloudBought(bought);
      reloadCloudBilling(forHost?.teamId);
    };
    if (!sold) {
      void call((c) => c.CreateCloudHost({ name: COPY.hostName, size })).then((r) => {
        setBusy(false);
        if (r.ok) done({ purchase: null, size, url: null, hostId: r.value.machineId, at });
        else setFailed({ title: cloudFailureText(r.error), note: "" });
      });
      return;
    }
    const extra = forHost === null ? { name: COPY.hostName } : { hostId: forHost.id, ...(forHost.teamId === undefined ? {} : { teamId: forHost.teamId }) };
    void call((c) => c.BuyCloudPackage({ size, autoAdd: auto && billing.autoAdd, ...extra })).then((r) => {
      setBusy(false);
      if (!r.ok) {
        const reason = (r.error as { reason?: string } | undefined)?.reason;
        return setFailed(reason === "refused" || reason === "not-signed-in" ? { title: cloudFailureText(r.error), note: "" } : copy.failed);
      }
      window.open(r.value.url, "_blank", "noopener,noreferrer");
      done({ purchase: r.value.purchase, size, url: r.value.url, teamId: forHost?.teamId, hostId: forHost?.id ?? null, at });
    });
  };
  const benefits: readonly { readonly icon: IconName; readonly text: string }[] = [
    { icon: "layers", text: copy.together },
    { icon: "clock", text: copy.hours.replaceAll("{n}", String(offer?.agents ?? (size === "large" ? 8 : 4))) },
    { icon: "phone", text: copy.phone },
  ];
  const notice = failed ?? problem;
  return (
    <>
      <StepHead
        title={
          <>
            {copy.title[0]}
            <br />
            {copy.title[1]}
          </>
        }
      />
      <ul className="my-5 flex flex-col gap-2.5">
        {benefits.map((b) => (
          <li key={b.icon} className="flex items-center gap-2.5 text-ui-base text-text">
            <Icon name={b.icon} className="text-text-muted" />
            {b.text}
          </li>
        ))}
      </ul>
      {sold ? <CloudPackages offers={billing.offers} size={size} onPick={onSize} /> : null}
      {sold && billing.autoAdd && offer !== undefined ? (
        <label className="flex items-center gap-3.5 px-4 pt-3.5 text-ui-base text-text">
          <span className="flex min-w-0 flex-1 flex-col">
            {copy.auto}
            <span className="text-ui-sm text-text-muted">{auto ? autoAddLine(copy.autoOn, offer) : copy.autoOff}</span>
          </span>
          <Switch data-testid="cloud-buy-auto" aria-label={copy.auto} checked={auto} onCheckedChange={setAuto} />
        </label>
      ) : null}
      {notice === null ? null : <CloudNotice data-testid="cloud-buy-problem" tone="danger" title={notice.title} note={notice.note === "" ? undefined : notice.note} className="mt-4" />}
      <StepButton className={sold ? "mt-5" : "mt-auto"} data-testid="cloud-buy" disabled={busy || billing == null || problem !== null || (sold && offer === undefined)} onClick={begin}>
        {busy ? (sold ? copy.opening : copy.creating) : !sold || offer === undefined ? copy.startFree : copy.start.replace("{price}", money(offer.monthCents))}
      </StepButton>
      {sold ? <Fine>{copy.fine}</Fine> : null}
    </>
  );
}

function PayStep({ billing, bought }: { readonly billing: CloudBilling | null | undefined; readonly bought: CloudBought }) {
  const copy = COPY.pay;
  const offer = billing?.offers[bought.size];
  const rows = [
    { label: copy.package, value: COPY.pick.sizes[bought.size] },
    ...(offer === undefined ? [] : [{ label: copy.agents, value: String(offer.agents) }, { label: copy.hours, value: String(offer.hours) }]),
  ];
  return (
    <>
      <StepHead title={copy.title} note={copy.note} />
      <dl className="mt-6 flex flex-col divide-y divide-sidebar-line overflow-hidden rounded-card shadow-hairline">
        {rows.map((r) => (
          <div key={r.label} className="flex items-center justify-between px-4 py-3.5 text-ui-base">
            <dt className="text-text-muted">{r.label}</dt>
            <dd className="font-medium text-text">{r.value}</dd>
          </div>
        ))}
        {offer === undefined ? null : (
          <div className="flex items-center justify-between bg-s3-fill px-4 py-3.5 text-ui-base">
            <dt className="text-text">{copy.total}</dt>
            <dd data-testid="cloud-pay-total" className="text-ui-lg font-bold text-text">
              {money(offer.monthCents)}
            </dd>
          </div>
        )}
      </dl>
      <span role="status" className="mt-auto flex items-center justify-center gap-2.5 pt-6 text-ui-base text-text-muted">
        <span aria-hidden="true" className="cloud-spin" />
        {copy.waiting}
      </span>
      <StepButton variant="outline" className="mt-4" data-testid="cloud-pay-again" onClick={() => (bought.url === null ? undefined : window.open(bought.url, "_blank", "noopener,noreferrer"))}>
        {copy.again}
      </StepButton>
      <StepButton variant="quiet" className="mt-2.5" data-testid="cloud-pay-change" onClick={() => setCloudBought(null)}>
        {copy.change}
      </StepButton>
    </>
  );
}

/** One line of the start: done, under way, next, or where it stopped. */
function StartLine({ state, title, note, children }: { readonly state: "done" | "now" | "next" | "failed"; readonly title: string; readonly note?: string; readonly children?: ReactNode }) {
  return (
    <li data-state={state} className={cn("flex items-center gap-3 px-4 py-3.25", state === "next" && "opacity-55")}>
      <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center">
        {state === "done" ? <Icon name="success" weight="fill" size="lg" /> : state === "failed" ? <Icon name="warning" size="lg" className="text-status-danger" /> : state === "now" ? <span className="cloud-spin" /> : <span className="size-3.5 rounded-full shadow-check" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-ui-base font-semibold text-text">
        {title}
        {note === undefined ? null : <span className="text-ui-sm font-normal text-text-muted">{note}</span>}
        {children}
      </span>
    </li>
  );
}

function StartStep({ setup, bought, billing }: { readonly setup: CloudSetup; readonly bought: CloudBought; readonly billing: CloudBilling | null | undefined }) {
  const copy = COPY.start;
  const [now, setNow] = useState(() => Date.now());
  const [since] = useState(() => Date.now());
  const failed = setup.stage === "failed";
  useEffect(() => {
    if (failed) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [failed]);
  // An estimate, slower the longer it takes: it never reaches the end before the host does.
  const share = SHARE_MAX * (1 - Math.exp((-2 * (now - since)) / START_MS));
  const offer = billing?.offers[bought.size];
  return (
    <>
      <StepHead title={failed ? copy.failed : copy.title} note={failed ? copy.failedNote : copy.note} />
      <ol className="mt-6 flex flex-col divide-y divide-sidebar-line rounded-card shadow-hairline">
        {bought.purchase === null || offer === undefined ? null : <StartLine state="done" title={copy.package.replace("{size}", COPY.pick.sizes[bought.size])} note={copy.paid.replace("{price}", money(offer.monthCents))} />}
        {failed ? (
          <StartLine state="failed" title={COPY.hostName} note={COPY.live.failed.cloud} />
        ) : (
          <StartLine state="now" title={copy.host}>
            <Progress value={share} tone="neutral" aria-label={copy.host} className="mt-2 h-0.75" />
          </StartLine>
        )}
        <StartLine state="next" title={copy.agents} note={copy.agentsNote} />
      </ol>
      {failed ? (
        <StepButton
          className="mt-auto"
          data-testid="cloud-open-machines"
          onClick={() => {
            closeCloudWindow();
            openSettingsTab("machines");
          }}
        >
          {copy.machines}
        </StepButton>
      ) : null}
      <StepButton variant={failed ? "quiet" : "outline"} className={failed ? "mt-2.5" : "mt-auto"} data-testid="cloud-keep-working" onClick={closeCloudWindow}>
        {copy.keep}
      </StepButton>
      {failed ? null : <Fine>{copy.tell}</Fine>}
    </>
  );
}

function AgentsStep({ setup }: { readonly setup: CloudSetup }) {
  const { ask } = useCloudWindow();
  const copy = COPY.agents;
  const signedIn = signedInOn(setup);
  const ready = answers(ask, setup);
  const wanted = ask?.agent ?? ask?.wants;
  const { rows, page } = useConnectAgents(setup.host?.id ?? null, setup.host?.name ?? COPY.hostName, setup.agents, setup.refreshAgents, ready ? null : (wanted ?? SIGN_IN_AGENTS[0]));
  const text = ask?.text ?? "";
  const settled = ready && page === null;
  const finish = () => {
    const host = setup.host?.id;
    closeCloudWindow();
    setCloudBought(null);
    if (host !== undefined) ask?.start(host, signedIn);
  };
  return (
    <>
      <StepHead
        title={settled ? COPY.ready.title : wanted === undefined ? copy.title : copy.one.replace("{agent}", copy.labels[wanted])}
        note={settled ? COPY.ready.note : wanted === undefined ? copy.note : copy.oneNote}
      />
      <div className="mt-6 mb-4">{rows}</div>
      {ready ? (
        <StepButton className="mt-auto" data-testid="cloud-first-thread" onClick={finish}>
          {text === "" ? copy.done : copy.first}
        </StepButton>
      ) : (
        <StepButton variant="quiet" className="mt-auto" data-testid="cloud-agents-later" onClick={closeCloudWindow}>
          {copy.later}
        </StepButton>
      )}
      <Fine>{settled && text !== "" ? `“${text.length > 80 ? `${text.slice(0, 79)}…` : text}”` : copy.safe}</Fine>
    </>
  );
}
