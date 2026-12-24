import {
  ADD_DEVICE_COPY,
  type DiscoveredHost,
  MACHINES_COPY,
  type MachineConnectFailed,
  PAIRING_COPY,
  pairingCopy,
  type PairingPhase,
  type RemoteAccountView,
  type RemoteHostState,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { call, onConnected } from "@/data/connection";
import { CreateCloudHost } from "@/machines/create-cloud-host";
import { MachineTile } from "@/machines/machine-card";
import { reopenPairingPrompt } from "@/settings/pairing-prompt";
import { PhonePairingQr } from "@/settings/phone-pairing-qr";
import { openSettingsTab } from "@/settings/settings-store";
import { announcePairedHostsChanged, DEVICE_PATHS, type DevicePath, macStep, PATH_STEPS, phoneStep, phoneWindowBusy, type StepState, stepAt, timeLeft } from "./add-device-model";
import { CodeDigits } from "./code-digits";
import { PairingScreen } from "./pairing-screen";

/*
 * UI 14: the one "Add a device" flow, opened from Settings › Remote access and from Machines.
 * Choose iPhone · Another Mac · Server or cloud, then one screen per path that follows the pairing
 * (`data-step` on the dialog). Pairing itself is the existing protocol:
 * a phone scans the host window's QR code (or signs in with the same account), a Mac runs
 * `StartPairing`, a server is admitted from its pair link (`AddServer`).
 */

const PATH_ICON: Readonly<Record<DevicePath, IconName>> = { phone: "phone", mac: "computer", server: "server", cloud: "cloud" };

/** One step's words, with what it needs under them. */
function StepPanel({ title, body, testId, children }: { readonly title: string; readonly body?: ReactNode; readonly testId: string; readonly children?: ReactNode }) {
  return (
    <div data-testid={testId} role="status" className="flex flex-col items-start gap-1.5">
      <span className="text-ui-base font-semibold text-text">{title}</span>
      {body === undefined ? null : <span className="text-ui-base text-text-muted">{body}</span>}
      {children === undefined ? null : <div className="mt-2.5 flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** The flow's end: what is connected now, Done, and what to do with it. */
function DonePanel({ title, body, onDone, action }: { readonly title: string; readonly body: string; readonly onDone: () => void; readonly action?: { readonly label: string; readonly run: () => void } | undefined }) {
  return (
    <div data-testid="add-device-done" className="flex flex-col items-center py-2 text-center">
      <span aria-hidden="true" className="flex size-12 items-center justify-center rounded-xl border border-sidebar-line bg-surface-2 text-text">
        <Icon name="check" />
      </span>
      <DialogTitle className="mt-4">{title}</DialogTitle>
      <DialogDescription className="mt-2">{body}</DialogDescription>
      <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
        <Button type="button" variant={action === undefined ? "default" : "chip"} data-testid="add-device-close" onClick={onDone}>
          {ADD_DEVICE_COPY.done}
        </Button>
        {action === undefined ? null : (
          <Button type="button" data-testid="add-device-start-thread" onClick={action.run}>
            {action.label}
          </Button>
        )}
      </div>
    </div>
  );
}

function ChoosePath({ onPick }: { readonly onPick: (path: DevicePath) => void }) {
  return (
    <ul data-testid="add-device-choices" className="flex flex-col divide-y divide-sidebar-line overflow-hidden rounded-card border border-sidebar-line bg-surface">
      {DEVICE_PATHS.map((path) => (
        <li key={path}>
          <button
            type="button"
            data-testid={`add-device-${path}`}
            onClick={() => onPick(path)}
            className="flex min-h-15.5 w-full items-center gap-3.5 px-3.5 py-2.5 text-left outline-none hover:bg-surface-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:ring-inset"
          >
            <MachineTile icon={PATH_ICON[path]} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base font-semibold text-text">{ADD_DEVICE_COPY.choices[path].label}</span>
              <span className="text-ui-sm text-text-muted">{ADD_DEVICE_COPY.choices[path].note}</span>
            </span>
            <Icon name="chevronRight" size="sm" className="text-text-muted" />
          </button>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- Phone

const phoneDevices = (accounts: readonly RemoteAccountView[]): number => accounts.reduce((n, a) => n + a.devices.filter((d) => d.kind === "phone").length, 0);

/** The host window's code beside what to do on the iPhone. The window opens with this screen (its code carries a one-time token). */
function PhoneFlow({ onStep, onDone }: { readonly onStep: (s: StepState) => void; readonly onDone: () => void }) {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [phones, setPhones] = useState<number | null>(null);
  const baseline = useRef<number | null>(null);
  const opened = useRef(false);
  const [now, setNow] = useState(() => Date.now());
  const [sawRequest, setSawRequest] = useState(false);

  useEffect(
    () =>
      onConnected((client) =>
        Effect.all(
          [
            Stream.runForEach(client.WatchRemoteHost({}), (next) => Effect.sync(() => setHost(next))),
            Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => setSignedIn(next.signedIn))),
            Stream.runForEach(client.WatchRemoteAccounts({}), (next) => Effect.sync(() => setPhones(phoneDevices(next)))),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.ignore),
      ),
    [],
  );
  if (phones !== null && baseline.current === null) baseline.current = phones;
  const paired = phones !== null && baseline.current !== null && phones > baseline.current;

  // The phone window opens once remote access is on, and only when no window is open: opening
  // replaces the window, which would drop another device's pairing in flight (that one is shown as
  // busy, with Review and Stop).
  const on = host?.on === true;
  const noWindow = host !== null && host.pairing === null;
  useEffect(() => {
    if (!on || opened.current || !noWindow) return;
    opened.current = true;
    void call((c) => c.OpenPairingWindow({ phone: true }));
  }, [on, noWindow]);
  const windowOpen = host?.pairing != null;
  const phoneUrl = host?.pairing?.phoneUrl;
  /** A phone window was shown in this dialog: once it closes without a pairing, say why and offer Try again. */
  const [sawWindow, setSawWindow] = useState(false);
  useEffect(() => {
    if (phoneUrl !== undefined) setSawWindow(true);
  }, [phoneUrl]);
  const busy = phoneWindowBusy(host);
  useEffect(() => {
    if (!windowOpen) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [windowOpen]);
  const pending = host?.pairing?.pending ?? null;
  useEffect(() => {
    if (pending !== null) setSawRequest(true);
  }, [pending]);

  // Another device's window or request is not this phone's: it never moves these steps.
  const step = phoneStep(busy ? null : host, paired);
  useEffect(() => onStep(step), [step.current, onStep]);

  const copy = ADD_DEVICE_COPY.phone;
  if (step.current === "done") return <DonePanel title={copy.doneTitle} body={copy.doneBody} onDone={onDone} />;
  if (host !== null && !host.on) {
    return (
      <StepPanel testId="add-device-phone-off" title={copy.offTitle} body={signedIn ? copy.needsRemote : copy.signInFirst}>
        {signedIn ? (
          <Button data-testid="add-device-turn-on" size="sm" onClick={() => void call((c) => c.SetRemoteAccess({ on: true }))}>
            {copy.turnOn}
          </Button>
        ) : (
          <Button data-testid="add-device-sign-in" size="sm" onClick={() => (onDone(), openSettingsTab("remote"))}>
            {copy.signIn}
          </Button>
        )}
      </StepPanel>
    );
  }
  if (busy) {
    return (
      <StepPanel testId="add-device-phone-busy" title={copy.busyTitle} body={copy.busy}>
        {pending !== null ? (
          <Button data-testid="add-device-busy-review" size="sm" onClick={reopenPairingPrompt}>
            {PAIRING_COPY.review}
          </Button>
        ) : null}
        <Button data-testid="add-device-busy-stop" size="sm" variant="chip" onClick={() => void call((c) => c.ClosePairingWindow({}))}>
          {copy.stop}
        </Button>
      </StepPanel>
    );
  }
  if (step.current === "confirm" && pending !== null) {
    return (
      <StepPanel testId="add-device-step-confirm" title={copy.confirmTitle} body={copy.confirmBody}>
        <div className="flex w-full flex-col items-start gap-4">
          <CodeDigits data-testid="add-device-code" code={pending.code} />
          <Button data-testid="add-device-review" size="sm" onClick={reopenPairingPrompt}>
            {copy.review}
          </Button>
        </div>
      </StepPanel>
    );
  }
  if (sawWindow && !windowOpen) {
    // The window closed without a pairing: denied, or its countdown ran out before a scan.
    return (
      <div className="flex flex-col items-start gap-3">
        <span data-testid="add-device-not-paired" role="alert" data-reason={sawRequest ? "not-paired" : "expired"} className="text-ui-base text-status-danger">
          {sawRequest ? copy.notPaired : copy.expired}
        </span>
        <Button data-testid="add-device-retry" size="sm" onClick={() => (setSawRequest(false), void call((c) => c.OpenPairingWindow({ phone: true })))}>
          {ADD_DEVICE_COPY.tryAgain}
        </Button>
      </div>
    );
  }
  return (
    <div data-testid="add-device-step-scan" className="flex flex-col gap-5">
      <div className="flex items-center gap-6">
        {phoneUrl === undefined ? (
          <span role="status" className="flex size-45 shrink-0 items-center justify-center rounded-xl bg-surface text-ui-sm text-text-muted">
            {copy.starting}
          </span>
        ) : (
          <PhonePairingQr url={phoneUrl} />
        )}
        <ol className="flex flex-col gap-3.5">
          {copy.steps.map((text, i) => (
            <li key={text} className="flex gap-3 text-ui-base text-text">
              <span aria-hidden="true" className="flex size-5 shrink-0 items-center justify-center rounded-full bg-s3-fill-2 text-ui-xs font-semibold">
                {i + 1}
              </span>
              {/* "**words**": what the iPhone's own button says. */}
              <span>{text.split("**").map((part, j) => (j % 2 === 1 ? <strong key={part} className="font-semibold">{part}</strong> : part))}</span>
            </li>
          ))}
        </ol>
      </div>
      {host?.pairing == null ? null : (
        <div className="flex items-center justify-between gap-3 border-b border-sidebar-line pb-4.5 text-ui-sm text-text-muted">
          <span data-testid={host.pairing.connecting ? "add-device-connecting" : "add-device-waiting"} role="status" className="flex items-center gap-2.5">
            <Spinner />
            {host.pairing.connecting ? copy.connecting : copy.waiting}
          </span>
          <span data-testid="add-device-countdown" className="tabular-nums">
            {pairingCopy(copy.closesIn, { time: timeLeft(host.pairing.closesAt, now) })}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- Another Mac

const PORT_MAX = 65535;
/** `host:port`, the host an IPv4 address or a name ([IPv6]:port too). */
const ADDRESS = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9.-]+)):([0-9]{1,5})$/;
export const parseAddress = (raw: string): { address: string; port: number } | null => {
  const m = ADDRESS.exec(raw.trim());
  if (m === null) return null;
  const port = Number(m[3]);
  if (port < 1 || port > PORT_MAX) return null;
  return { address: m[1] ?? m[2]!, port };
};

type Target = { readonly address: string; readonly port: number; readonly name: string | undefined };

function MacFind({ onPick }: { readonly onPick: (t: Target) => void }) {
  const [hosts, setHosts] = useState<readonly DiscoveredHost[]>([]);
  const [typed, setTyped] = useState("");
  const [invalid, setInvalid] = useState(false);
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchDiscoveredHosts({}), (next) => Effect.sync(() => setHosts(next)))), []);
  const connectTyped = () => {
    const parsed = parseAddress(typed);
    setInvalid(parsed === null);
    if (parsed !== null) onPick({ ...parsed, name: undefined });
  };
  return (
    <div data-testid="add-device-step-find" className="flex flex-col gap-5">
      {hosts.length === 0 ? (
        <p data-testid="connect-discovered-empty" role="status" className="flex items-center gap-2.5 rounded-card border border-sidebar-line bg-surface px-3.5 py-4 text-ui-sm text-text-muted">
          <Spinner />
          {PAIRING_COPY.discoveredEmpty}
        </p>
      ) : (
        <ul className="flex flex-col divide-y divide-sidebar-line rounded-card border border-sidebar-line bg-surface">
          {hosts.map((h) => (
            <li key={h.hostId} data-testid="discovered-host" data-host-id={h.hostId} className="flex min-h-15.5 items-center gap-3.5 px-3.5 py-2.5">
              <MachineTile icon="monitor" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span data-testid="discovered-host-name" className="truncate text-ui-base font-semibold text-text">
                  {h.name}
                </span>
                {/* Two Macs with one name: what tells them apart. */}
                <span data-testid={h.hint === undefined ? undefined : "discovered-host-hint"} className="truncate text-ui-sm text-text-muted">
                  {h.hint ?? (h.paired ? ADD_DEVICE_COPY.mac.pairedAlready : ADD_DEVICE_COPY.mac.onNetwork)}
                </span>
              </span>
              <Button
                type="button"
                variant="chip"
                size="sm"
                data-testid="discovered-host-connect"
                aria-label={`${PAIRING_COPY.connect} ${h.name}`}
                disabled={h.addresses.length === 0}
                onClick={() => onPick({ address: h.addresses[0]!, port: h.port, name: h.name })}
              >
                {PAIRING_COPY.connect}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm text-text-muted">{PAIRING_COPY.addressLabel}</span>
        <div className="flex gap-2">
          <Input
            data-testid="connect-address"
            aria-label={PAIRING_COPY.addressLabel}
            aria-invalid={invalid}
            value={typed}
            placeholder={PAIRING_COPY.addressPlaceholder}
            spellCheck={false}
            onChange={(e) => {
              setTyped(e.target.value);
              setInvalid(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") connectTyped();
            }}
          />
          <Button type="button" variant="chip" data-testid="connect-address-go" disabled={typed.trim() === ""} onClick={connectTyped}>
            {PAIRING_COPY.connect}
          </Button>
        </div>
        {invalid ? (
          <span data-testid="connect-address-invalid" className="text-ui-sm text-status-danger">
            {PAIRING_COPY.addressInvalid}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function MacFlow({ onStep, onPaired, onDone }: { readonly onStep: (s: StepState) => void; readonly onPaired?: (() => void) | undefined; readonly onDone: () => void }) {
  const [target, setTarget] = useState<Target | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<PairingPhase["phase"] | "error" | null>(null);
  const [paired, setPaired] = useState<{ readonly hostId: string; readonly name: string } | null>(null);
  const step = macStep(target !== null, paired === null ? phase : "paired");
  useEffect(() => onStep(step), [step.current, onStep]);

  if (target === null) return <MacFind onPick={(t) => (setPhase(null), setTarget(t))} />;
  if (paired !== null) {
    const copy = ADD_DEVICE_COPY.mac;
    return (
      <DonePanel
        title={pairingCopy(copy.doneTitle, { hostName: paired.name })}
        body={copy.doneBody}
        onDone={onDone}
        // Its own window, on its new thread screen: what starts there runs there.
        action={{ label: pairingCopy(copy.startThread, { hostName: paired.name }), run: () => (onDone(), void window.aftermathShell?.openRemoteWindow?.(paired.hostId)) }}
      />
    );
  }
  return (
    <PairingScreen
      key={attempt}
      address={target.address}
      port={target.port}
      hostName={target.name}
      onPhase={setPhase}
      onPaired={(hostId, name) => (setPaired({ hostId, name }), announcePairedHostsChanged(), onPaired?.())}
      onRetry={() => (setPhase(null), setAttempt((n) => n + 1))}
      onTypeAddress={() => (setPhase(null), setTarget(null))}
    />
  );
}

// ---------------------------------------------------------------- Server or cloud

const serverFailure = (error: unknown): string => {
  const reason = (error as Partial<MachineConnectFailed> | undefined)?.reason;
  return reason === undefined ? MACHINES_COPY.connectFailures.unreachable : MACHINES_COPY.connectFailures[reason];
};

/** The pair link's form: its button is in the dialog's footer. */
const SERVER_FORM = "add-server-form";

/** An own server's pair link; `cloudOnly`: a cloud host instead. `onReady` says when there is a link to add. */
function ServerFlow({
  onStep,
  onDone,
  onReady,
  cloudOnly,
}: {
  readonly onStep: (s: StepState) => void;
  readonly onDone: () => void;
  readonly onReady: (ready: boolean) => void;
  readonly cloudOnly: boolean;
}) {
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<"link" | "connect" | "done" | "cloud-done">("link");
  const step = state === "cloud-done" ? "done" : state;
  useEffect(() => onStep(step === "done" ? { current: "done", done: ["link", "connect", "done"] } : stepAt("server", step)), [step, onStep]);
  const copy = ADD_DEVICE_COPY.server;
  const addServer = () => {
    setState("connect");
    setError(null);
    void call((c) => c.AddServer({ link })).then((r) => {
      if (r.ok) setState("done");
      else {
        setState("link");
        setError(serverFailure(r.error));
      }
    });
  };
  if (state === "done") return <DonePanel title={copy.doneTitle} body={copy.doneBody} onDone={onDone} />;
  if (state === "cloud-done") return <DonePanel title={copy.cloudDoneTitle} body={copy.cloudDoneBody} onDone={onDone} />;
  if (state === "connect") return <StepPanel testId="add-device-step-connect" title={copy.connecting} />;
  if (cloudOnly) {
    return (
      <div data-testid="add-device-cloud">
        <CreateCloudHost onCreated={() => setState("cloud-done")} />
      </div>
    );
  }
  return (
    <form
      id={SERVER_FORM}
      data-testid="add-device-step-link"
      className="flex flex-col gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (link.trim() !== "") addServer();
      }}
    >
      <Input
        data-testid="add-server-link"
        aria-label={MACHINES_COPY.serverLinkLabel}
        value={link}
        placeholder={MACHINES_COPY.serverLinkPlaceholder}
        spellCheck={false}
        aria-invalid={error !== null}
        onChange={(e) => {
          setLink(e.target.value);
          onReady(e.target.value.trim() !== "");
          setError(null);
        }}
      />
      {error === null ? null : (
        <span data-testid="add-server-error" role="alert" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
    </form>
  );
}

// ---------------------------------------------------------------- the dialog

/**
 * "Add a device". `initial` opens it on a path (Machines' Connect on an unpaired Mac, "Pair a
 * phone"); Back returns to the choice. Closing it ends a Mac pairing in progress (the pairing
 * screen unmounts); a phone's pairing window stays open on the host with its countdown.
 */
export function AddDeviceDialog({
  open,
  onClose,
  initial = null,
  onPaired,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initial?: DevicePath | null;
  readonly onPaired?: () => void;
}) {
  const [path, setPath] = useState<DevicePath | null>(initial);
  const [step, setStep] = useState<StepState | null>(null);
  const [linkReady, setLinkReady] = useState(false);
  useEffect(() => {
    setPath(open ? initial : null);
    setStep(null);
  }, [open, initial]);
  const pick = (next: DevicePath | null) => {
    setStep(null);
    setLinkReady(false);
    setPath(next);
  };
  const close = () => (announcePairedHostsChanged(), onClose());
  const done = step?.current === "done";
  const title = path === null ? ADD_DEVICE_COPY.title : path === "cloud" ? ADD_DEVICE_COPY.add.replace("{what}", ADD_DEVICE_COPY.choices.cloud.inTitle) : ADD_DEVICE_COPY[path].title;
  const body = path === null ? ADD_DEVICE_COPY.chooseNote : path === "cloud" ? ADD_DEVICE_COPY.choices.cloud.note : path === "phone" ? ADD_DEVICE_COPY.choices.phone.note : ADD_DEVICE_COPY[path].body;
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? undefined : close())}>
      <DialogContent
        data-testid="add-device-dialog"
        data-path={path ?? "choose"}
        data-step={step?.current ?? (path === null ? "choose" : PATH_STEPS[path][0]!.id)}
        showCloseButton={false}
        className={done ? "sm:max-w-100" : path === "phone" ? "sm:max-w-120" : path === "mac" ? "sm:max-w-115" : "sm:max-w-110"}
      >
        {done ? null : (
          <DialogHeader>
            {path === null ? null : (
              <Button type="button" variant="quiet" size="sm" data-testid="add-device-back" className="-ml-2 self-start" onClick={() => pick(null)}>
                <Icon name="arrowLeft" size="sm" />
                {ADD_DEVICE_COPY.back}
              </Button>
            )}
            <DialogTitle>{title}</DialogTitle>
            {/* The choice says it all by its rows, the iPhone screen by its steps. */}
            <DialogDescription className={path === null || path === "phone" ? "sr-only" : undefined}>{body}</DialogDescription>
          </DialogHeader>
        )}
        {path === null ? <ChoosePath onPick={pick} /> : null}
        {path === "phone" ? <PhoneFlow onStep={setStep} onDone={close} /> : null}
        {path === "mac" ? <MacFlow onStep={setStep} onPaired={onPaired} onDone={close} /> : null}
        {path === "server" || path === "cloud" ? <ServerFlow key={path} onStep={setStep} onDone={close} onReady={setLinkReady} cloudOnly={path === "cloud"} /> : null}
        {done ? null : (
          <DialogFooter>
            {path === "server" && step?.current === "link" ? (
              <Button type="button" variant="quiet" size="sm" data-testid="add-device-use-cloud" className="-ml-2 sm:mr-auto" onClick={() => pick("cloud")}>
                <Icon name="cloud" size="sm" />
                {ADD_DEVICE_COPY.server.orCloud}
              </Button>
            ) : null}
            <Button type="button" variant={path === "phone" ? "chip" : "quiet"} size="sm" data-testid="add-device-close" onClick={close}>
              {path === "phone" ? ADD_DEVICE_COPY.close : ADD_DEVICE_COPY.cancel}
            </Button>
            {path === "server" && step?.current === "link" ? (
              <Button type="submit" form={SERVER_FORM} size="sm" data-testid="add-server-go" disabled={!linkReady}>
                {ADD_DEVICE_COPY.server.add}
              </Button>
            ) : null}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
