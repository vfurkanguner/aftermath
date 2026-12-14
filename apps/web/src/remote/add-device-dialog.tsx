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
import { Illustration, type IllustrationName } from "@/components/ui/illustration";
import { Input } from "@/components/ui/input";
import { StatusBadge } from "@/components/ui/status";
import { Stepper } from "@/components/ui/stepper";
import { TintedIcon } from "@/components/ui/tinted-icon";
import type { Hue } from "@/components/ui/hue";
import { call, onConnected } from "@/data/connection";
import { CreateCloudHost } from "@/machines/machines-section";
import { reopenPairingPrompt } from "@/settings/pairing-prompt";
import { PhonePairingQr } from "@/settings/phone-pairing-qr";
import { announcePairedHostsChanged, DEVICE_PATHS, type DevicePath, macStep, PATH_STEPS, phoneStep, phoneWindowBusy, type StepState, stepAt, timeLeft } from "./add-device-model";
import { formatCode, PairingScreen } from "./pairing-screen";

/*
 * UI 14: the one "Add a device" flow, opened from Settings › Remote access and from Machines.
 * Choose Phone · Another Mac · Server or cloud, then one screen per step under a progress stepper
 * (`data-step` on the dialog), each with its illustration. Pairing itself is the existing protocol:
 * a phone scans the host window's QR code (or signs in with the same account), a Mac runs
 * `StartPairing`, a server is admitted from its pair link (`AddServer`).
 */

const PATH_LOOK: Readonly<Record<DevicePath, { icon: IconName; hue: Hue }>> = {
  phone: { icon: "phone", hue: "teal" },
  mac: { icon: "computer", hue: "violet" },
  server: { icon: "cloud", hue: "blue" },
};

/** One step's screen: its illustration, a title, a line, then what the step needs. */
function StepPanel({ illustration, title, body, testId, children }: { readonly illustration: IllustrationName; readonly title: string; readonly body?: ReactNode; readonly testId: string; readonly children?: ReactNode }) {
  return (
    <div data-testid={testId} className="flex flex-col items-center gap-3 text-center">
      <Illustration name={illustration} size="md" />
      <span className="text-ui-md font-medium text-text">{title}</span>
      {body === undefined ? null : <span className="max-w-sm text-ui-sm text-text-muted">{body}</span>}
      {children}
    </div>
  );
}

function ChoosePath({ onPick }: { readonly onPick: (path: DevicePath) => void }) {
  return (
    <ul data-testid="add-device-choices" className="flex flex-col gap-2">
      {DEVICE_PATHS.map((path) => (
        <li key={path}>
          <button
            type="button"
            data-testid={`add-device-${path}`}
            onClick={() => onPick(path)}
            className="flex w-full items-center gap-3 rounded-lg bg-surface-2 px-3 py-3 text-left outline-none hover:bg-border focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <TintedIcon name={PATH_LOOK[path].icon} hue={PATH_LOOK[path].hue} size="lg" />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui-base font-medium text-text">{ADD_DEVICE_COPY.choices[path].label}</span>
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

/** `atScan`: opened to show an already-open phone window's code, so it starts at "Scan or sign in". */
function PhoneFlow({ onStep, atScan }: { readonly onStep: (s: StepState) => void; readonly atScan: boolean }) {
  const [host, setHost] = useState<RemoteHostState | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [accountSignIn, setAccountSignIn] = useState(false);
  const [openSeen, setOpenSeen] = useState(atScan);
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
            Stream.runForEach(client.AuthState({}), (next) => Effect.sync(() => (setSignedIn(next.signedIn), setEmail(next.email)))),
            Stream.runForEach(client.WatchRemoteAccounts({}), (next) => Effect.sync(() => setPhones(phoneDevices(next)))),
          ],
          { concurrency: "unbounded", discard: true },
        ).pipe(Effect.ignore),
      ),
    [],
  );
  useEffect(() => {
    let live = true;
    void call((c) => c.GetSignInOptions({})).then((r) => live && r.ok && setAccountSignIn(r.value.account));
    return () => {
      live = false;
    };
  }, []);
  if (phones !== null && baseline.current === null) baseline.current = phones;
  const paired = phones !== null && baseline.current !== null && phones > baseline.current;

  // The host's phone window opens once remote access is on and the owner moved on to "Scan or sign
  // in" (the QR code carries its one-time token; just looking at the path opens nothing), and only
  // when no window is open: opening replaces the window, which would drop another device's pairing
  // in flight (that one is shown as busy, with Review and Stop).
  const on = host?.on === true;
  const noWindow = host !== null && host.pairing === null;
  useEffect(() => {
    if (!on || !openSeen || opened.current || !noWindow) return;
    opened.current = true;
    void call((c) => c.OpenPairingWindow({ phone: true }));
  }, [on, openSeen, noWindow]);
  const windowOpen = host?.pairing != null;
  const phoneUrlNow = host?.pairing?.phoneUrl;
  /** A phone window was shown in this dialog: once it closes without a pairing, say why and offer Try again. */
  const [sawWindow, setSawWindow] = useState(false);
  useEffect(() => {
    if (phoneUrlNow !== undefined) setSawWindow(true);
  }, [phoneUrlNow]);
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
  const step = phoneStep(openSeen, busy ? null : host, paired);
  useEffect(() => onStep(step), [step.current, onStep]);

  if (host !== null && !host.on) {
    return (
      <StepPanel testId="add-device-phone-off" illustration="phonePairing" title={ADD_DEVICE_COPY.phone.openTitle} body={signedIn ? ADD_DEVICE_COPY.phone.needsRemote : ADD_DEVICE_COPY.phone.signInFirst}>
        {signedIn ? (
          <Button data-testid="add-device-turn-on" size="sm" onClick={() => void call((c) => c.SetRemoteAccess({ on: true }))}>
            {ADD_DEVICE_COPY.phone.turnOn}
          </Button>
        ) : null}
      </StepPanel>
    );
  }
  if (step.current === "open") {
    return (
      <StepPanel testId="add-device-step-open" illustration="phonePairing" title={ADD_DEVICE_COPY.phone.openTitle} body={ADD_DEVICE_COPY.phone.openBody}>
        <Button data-testid="add-device-next" size="sm" onClick={() => setOpenSeen(true)}>
          {ADD_DEVICE_COPY.next}
        </Button>
      </StepPanel>
    );
  }
  if (step.current === "done") {
    return <StepPanel testId="add-device-done" illustration="allDone" title={ADD_DEVICE_COPY.phone.doneTitle} body={ADD_DEVICE_COPY.phone.doneBody} />;
  }
  if (busy) {
    return (
      <StepPanel testId="add-device-phone-busy" illustration="phonePairing" title={ADD_DEVICE_COPY.phone.qrTitleOnly} body={ADD_DEVICE_COPY.phone.busy}>
        <span className="flex gap-2">
          {pending !== null ? (
            <Button data-testid="add-device-busy-review" size="sm" variant="secondary" onClick={reopenPairingPrompt}>
              {PAIRING_COPY.review}
            </Button>
          ) : null}
          <Button data-testid="add-device-busy-stop" size="sm" variant="secondary" onClick={() => void call((c) => c.ClosePairingWindow({}))}>
            {ADD_DEVICE_COPY.phone.stop}
          </Button>
        </span>
      </StepPanel>
    );
  }
  if (step.current === "confirm" && pending !== null && pending.deviceKind === "phone") {
    return (
      <StepPanel testId="add-device-step-confirm" illustration="phonePairing" title={ADD_DEVICE_COPY.phone.confirmTitle} body={ADD_DEVICE_COPY.phone.confirmBody}>
        <p data-testid="add-device-code" className="font-mono text-3xl tracking-widest text-text tabular-nums">
          {formatCode(pending.code)}
        </p>
        <Button data-testid="add-device-review" size="sm" onClick={reopenPairingPrompt}>
          {ADD_DEVICE_COPY.phone.review}
        </Button>
      </StepPanel>
    );
  }
  const phoneUrl = host?.pairing?.phoneUrl;
  const account = accountSignIn && signedIn;
  return (
    <div data-testid="add-device-step-scan" className="flex flex-col gap-4">
      {sawWindow && !windowOpen ? (
        // The window closed without a pairing: denied, or its countdown ran out before a scan.
        <div className="flex flex-col items-center gap-2 text-center">
          <span data-testid="add-device-not-paired" data-reason={sawRequest ? "not-paired" : "expired"} className="text-ui-sm text-status-danger">
            {sawRequest ? ADD_DEVICE_COPY.phone.notPaired : ADD_DEVICE_COPY.phone.expired}
          </span>
          <Button
            data-testid="add-device-retry"
            size="sm"
            variant="secondary"
            onClick={() => (setSawRequest(false), void call((c) => c.OpenPairingWindow({ phone: true })))}
          >
            {ADD_DEVICE_COPY.tryAgain}
          </Button>
        </div>
      ) : null}
      {account ? (
        <div data-testid="add-device-account-path" className="flex items-start gap-3 rounded-lg bg-surface-2 p-3">
          <TintedIcon name="account" hue="teal" size="md" />
          <span className="flex min-w-0 flex-col gap-0.5">
            <span className="text-ui-base font-medium text-text">{ADD_DEVICE_COPY.phone.accountTitle}</span>
            <span className="text-ui-sm text-text-muted">{pairingCopy(ADD_DEVICE_COPY.phone.accountBody, { email: email ?? "your Aftermath account" })}</span>
          </span>
        </div>
      ) : null}
      <span className="text-ui-sm font-medium text-text-muted">{account ? ADD_DEVICE_COPY.phone.qrTitle : ADD_DEVICE_COPY.phone.qrTitleOnly}</span>
      {phoneUrl !== undefined ? (
        <PhonePairingQr url={phoneUrl} />
      ) : sawWindow && !windowOpen ? null : (
        <span className="text-ui-sm text-text-muted">{PAIRING_COPY.connecting}</span>
      )}
      <span className="flex items-center gap-2">
        {host?.pairing?.connecting ? (
          <StatusBadge data-testid="add-device-connecting" tone="running" dot>
            {ADD_DEVICE_COPY.phone.connecting}
          </StatusBadge>
        ) : null}
        {host?.pairing == null ? null : (
          <span data-testid="add-device-countdown" className="text-ui-sm text-text-muted tabular-nums">
            {pairingCopy(ADD_DEVICE_COPY.phone.closesIn, { time: timeLeft(host.pairing.closesAt, now) })}
          </span>
        )}
      </span>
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
    <div data-testid="add-device-step-find" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm text-text-muted">{PAIRING_COPY.discoveredLabel}</span>
        {hosts.length === 0 ? (
          <p data-testid="connect-discovered-empty" className="text-ui-sm text-text-muted">
            {PAIRING_COPY.discoveredEmpty}
          </p>
        ) : (
          <ul className="flex flex-col gap-1">
            {hosts.map((h) => (
              <li key={h.hostId}>
                <button
                  type="button"
                  data-testid="discovered-host"
                  data-host-id={h.hostId}
                  disabled={h.addresses.length === 0}
                  onClick={() => onPick({ address: h.addresses[0]!, port: h.port, name: h.name })}
                  className="flex w-full items-center gap-3 rounded-lg bg-surface-2 px-3 py-2 text-left text-ui-base text-text outline-none hover:bg-border focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <TintedIcon name="computer" hue="violet" size="md" />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span data-testid="discovered-host-name" className="truncate">
                      {h.name}
                    </span>
                    {/* Two Macs with one name: what tells them apart. */}
                    {h.hint !== undefined ? (
                      <span data-testid="discovered-host-hint" className="truncate text-ui-sm text-text-muted">
                        {h.hint}
                      </span>
                    ) : null}
                  </span>
                  {h.paired ? <StatusBadge tone="neutral">{PAIRING_COPY.paired}</StatusBadge> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-ui-sm text-text-muted">{PAIRING_COPY.addressLabel}</span>
        <div className="flex gap-2">
          <Input
            data-testid="connect-address"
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
          <Button type="button" data-testid="connect-address-go" disabled={typed.trim() === ""} onClick={connectTyped}>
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

function MacFlow({ onStep, onPaired }: { readonly onStep: (s: StepState) => void; readonly onPaired?: (() => void) | undefined }) {
  const [readySeen, setReadySeen] = useState(false);
  const [target, setTarget] = useState<Target | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<PairingPhase["phase"] | "error" | null>(null);
  const step = macStep(target !== null, readySeen, phase);
  useEffect(() => onStep(step), [step.current, onStep]);

  if (!readySeen) {
    return (
      <StepPanel testId="add-device-step-ready" illustration="machines" title={ADD_DEVICE_COPY.mac.readyTitle} body={ADD_DEVICE_COPY.mac.readyBody}>
        <Button data-testid="add-device-next" size="sm" onClick={() => setReadySeen(true)}>
          {ADD_DEVICE_COPY.next}
        </Button>
      </StepPanel>
    );
  }
  if (target === null) return <MacFind onPick={(t) => (setPhase(null), setTarget(t))} />;
  return (
    <PairingScreen
      key={attempt}
      address={target.address}
      port={target.port}
      hostName={target.name}
      onPhase={setPhase}
      onPaired={() => (announcePairedHostsChanged(), onPaired?.())}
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

function ServerFlow({ onStep }: { readonly onStep: (s: StepState) => void }) {
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [state, setState] = useState<"link" | "connect" | "done">("link");
  useEffect(() => onStep(state === "done" ? { current: "done", done: ["link", "connect", "done"] } : stepAt("server", state)), [state, onStep]);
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
  if (state === "done") return <StepPanel testId="add-device-done" illustration="allDone" title={ADD_DEVICE_COPY.server.doneTitle} body={ADD_DEVICE_COPY.server.doneBody} />;
  if (state === "connect") return <StepPanel testId="add-device-step-connect" illustration="machines" title={ADD_DEVICE_COPY.server.connecting} />;
  return (
    <div data-testid="add-device-step-link" className="flex flex-col gap-1.5">
      <span className="text-ui-sm text-text-muted">{MACHINES_COPY.serverLinkLabel}</span>
      <div className="flex gap-2">
        <Input
          data-testid="add-server-link"
          value={link}
          placeholder={MACHINES_COPY.serverLinkPlaceholder}
          spellCheck={false}
          onChange={(e) => {
            setLink(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && link.trim() !== "") addServer();
          }}
        />
        <Button type="button" data-testid="add-server-go" disabled={link.trim() === ""} onClick={addServer}>
          {MACHINES_COPY.connect}
        </Button>
      </div>
      <span className="text-ui-sm text-text-muted">{MACHINES_COPY.serverLinkHelp}</span>
      {error === null ? null : (
        <span data-testid="add-server-error" className="text-ui-sm text-status-danger">
          {error}
        </span>
      )}
      {/* Cloud 3: a managed cloud host, made here (a name and Create). */}
      <div data-testid="add-device-cloud" className="flex flex-col gap-1.5 pt-3">
        <span className="text-ui-sm text-text-muted">{MACHINES_COPY.addOptions.cloud.label}</span>
        <CreateCloudHost onCreated={() => setState("done")} />
      </div>
    </div>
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
  phoneAtScan = false,
  onPaired,
}: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly initial?: DevicePath | null;
  /** Opened to show an open phone window's code ("Scan the code"): the phone path starts at its scan step. */
  readonly phoneAtScan?: boolean;
  readonly onPaired?: () => void;
}) {
  const [path, setPath] = useState<DevicePath | null>(initial);
  const [step, setStep] = useState<StepState | null>(null);
  useEffect(() => {
    setPath(open ? initial : null);
    setStep(null);
  }, [open, initial]);
  const pick = (next: DevicePath | null) => {
    setStep(null);
    setPath(next);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => (o ? undefined : (announcePairedHostsChanged(), onClose()))}>
      <DialogContent data-testid="add-device-dialog" data-path={path ?? "choose"} data-step={step?.current ?? (path === null ? "choose" : PATH_STEPS[path][0]!.id)} showCloseButton={false} className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{path === null ? ADD_DEVICE_COPY.title : `${ADD_DEVICE_COPY.title} · ${ADD_DEVICE_COPY.choices[path].label}`}</DialogTitle>
          <DialogDescription>{path === null ? ADD_DEVICE_COPY.chooseNote : ADD_DEVICE_COPY.choices[path].note}</DialogDescription>
        </DialogHeader>
        {path === null ? null : <Stepper data-testid="add-device-stepper" steps={PATH_STEPS[path]} current={step?.current ?? PATH_STEPS[path][0]!.id} done={step?.done ?? []} />}
        {path === null ? <ChoosePath onPick={pick} /> : null}
        {path === "phone" ? <PhoneFlow onStep={setStep} atScan={phoneAtScan && path === initial} /> : null}
        {path === "mac" ? <MacFlow onStep={setStep} onPaired={onPaired} /> : null}
        {path === "server" ? <ServerFlow onStep={setStep} /> : null}
        <DialogFooter>
          {path !== null && step?.current !== "done" ? (
            <Button type="button" variant="ghost" data-testid="add-device-back" onClick={() => pick(null)}>
              <Icon name="chevronLeft" size="sm" />
              {ADD_DEVICE_COPY.back}
            </Button>
          ) : null}
          <Button
            type="button"
            variant={step?.current === "done" ? "default" : "outline"}
            data-testid="add-device-close"
            onClick={() => (announcePairedHostsChanged(), onClose())}
          >
            {step?.current === "done" ? ADD_DEVICE_COPY.done : ADD_DEVICE_COPY.close}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
