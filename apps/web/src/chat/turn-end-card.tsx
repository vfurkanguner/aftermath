import { type Account, accountLabel, actorLine } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon, type IconName } from "@/components/ui/icon";
import { useAccounts } from "@/data/accounts";
import { isWorkingThere, lastEffortFor, queueMessage, send, setThreadAccount, setThreadAgent, useAgents, useThreadMeta } from "@/data/store";
import type { TurnView } from "@/data/thread-view";
import { useMinuteNow, usePlanLimits } from "@/data/usage";
import { openAccountTerminal } from "@/dock/panel-openers";
import { cn } from "@/lib/utils";
import { windowView } from "@/usage/plan-math";
import { connectAgentsOn } from "@/machines/cloud-setup";
import { ChoiceRow } from "./choice-row";
import { isSignInAgent } from "./draft-machine";
import { useLeaving } from "./leaving";
import { sayThere } from "./leaving-send";
import { useMachines } from "./move-targets";
import { isOf } from "./moves";
import { requestSandboxToggle } from "./sandbox-toggle";
import { isRemoteWindow } from "@/remote/remote-config";
import { useMoves } from "./use-moves";
import { resetTime, stepsDone, type TurnEndMarker } from "./turn-end";

/*
 * How a turn that stopped early says so: what happened in plain words, what is kept, and the way
 * on. The owner's own Stop is one quiet word.
 */

/** What Continue sends: the agent's session is resumed and still knows the work so far. */
const CONTINUE_TEXT = "Continue where you left off.";
const RETRY_WITHOUT_FILES_HINT = "The attachments cannot be sent again: attach them again if the agent needs them.";
const SANDBOX_SWITCH_LABEL = "Switch this thread to Unsandboxed";

type Tone = "danger" | "warning" | "neutral";
const TILE: Readonly<Record<Tone, string>> = {
  danger: "bg-status-danger-bg text-status-danger",
  warning: "bg-s3-fill-2 text-status-warning",
  neutral: "bg-s3-fill-2 text-text",
};

function EndCard({ icon, tone, title, text, testId, kind, reason, children, below }: { icon: IconName; tone: Tone; title: ReactNode; text: ReactNode; testId: string; kind: string; reason?: string; children?: ReactNode; below?: ReactNode }) {
  return (
    <div role="alert" className="not-prose flex w-full min-w-0 flex-col gap-3.5 rounded-card border border-control-ring bg-surface p-4.5">
      <div className="flex min-w-0 gap-3">
        <span aria-hidden="true" className={cn("flex size-8 shrink-0 items-center justify-center rounded-md", TILE[tone])}>
          <Icon name={icon} weight={tone === "danger" ? "fill" : "regular"} />
        </span>
        <div data-testid={testId} data-kind={kind} data-reason={reason} className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span data-testid="turn-end-title" className="text-ui-md font-semibold text-text">
            {title}
          </span>
          {text === null || text === "" ? null : (
            <span data-testid="turn-end-text" className="max-h-40 overflow-auto text-ui-base break-words whitespace-pre-wrap text-text-muted">
              {text}
            </span>
          )}
        </div>
      </div>
      {below}
      {children === undefined || children === null ? null : <div className="flex flex-wrap items-center gap-2">{children}</div>}
    </div>
  );
}

/** A send in flight, by the button it was pressed on: every way on waits for it, so two presses never send twice. */
const useSending = <Way extends string>(): readonly [Way | null, (way: Way, run: () => Promise<unknown>) => void] => {
  const [sending, setSending] = useState<Way | null>(null);
  return [
    sending,
    (way, run) => {
      if (sending !== null) return;
      setSending(way);
      void run().finally(() => setSending(null));
    },
  ];
};

/**
 * Continue goes on in the same session; Start over sends the owner's message again. Stored
 * attachments cannot be staged again from here, so a turn that had some says so on the button. A
 * turn that did nothing has nothing to continue: it only offers to try again.
 */
function WaysOn({ threadId, turn, second = false }: { threadId: string; turn: TurnView; /** Another button leads the card. */ second?: boolean }) {
  const [sending, run] = useSending<"continue" | "retry">();
  // To another machine it goes as from the composer: in the chat at once, its agent at work under it.
  const say = (text: string): Promise<unknown> => (isWorkingThere(threadId) ? sayThere(threadId, text) : send(threadId, text));
  const worked = turn.parts.length > 0;
  const withFiles = turn.userAttachments.length > 0;
  return (
    <>
      {worked ? (
        <Button data-testid="turn-continue" variant={second ? "chip" : "primary"} size="sm" disabled={sending !== null} loading={sending === "continue"} onClick={() => run("continue", () => say(CONTINUE_TEXT))}>
          <Icon name="play" size="sm" />
          Continue
        </Button>
      ) : null}
      {turn.userText === "" ? null : (
        <Button
          data-testid="turn-retry"
          variant={worked || second ? "chip" : "primary"}
          size="sm"
          disabled={sending !== null}
          loading={sending === "retry"}
          title={withFiles ? RETRY_WITHOUT_FILES_HINT : undefined}
          onClick={() => run("retry", () => say(turn.userText))}
        >
          {`${worked ? "Start over" : "Try again"}${withFiles ? " without attachments" : ""}`}
        </Button>
      )}
    </>
  );
}

/** The raw error, behind a quiet line at the card's end. */
function useDetails(details: string | null): { toggle: ReactNode; box: ReactNode } {
  const [open, setOpen] = useState(false);
  if (details === null) return { toggle: null, box: null };
  return {
    toggle: (
      <Button data-testid="turn-error-details-toggle" variant="quiet" size="sm" className="ml-auto" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        Error details
        <Icon name="chevronRight" size="sm" className={cn("transition-transform duration-(--motion-fast)", open && "rotate-90")} />
      </Button>
    ),
    box: open ? (
      <pre data-testid="turn-error-details" className="max-h-60 overflow-auto rounded-lg bg-s3-fill px-3 py-2.5 font-mono text-ui-sm break-words whitespace-pre-wrap text-text-muted">
        {details}
      </pre>
    ) : null,
  };
}

/** The other accounts this thread can go on with: the same agent's first, then other agents'. */
const useOtherAccounts = (threadId: string, usedId: string | null): readonly Account[] => {
  const accounts = useAccounts();
  const agents = useAgents();
  const thread = useThreadMeta(threadId);
  const used = usedId ?? thread?.accountId ?? null;
  // A card's thread stays on its card's account; a nested or moving one is not switched from here.
  if (accounts === null || thread === undefined || thread.card !== undefined || thread.move !== undefined) return [];
  return accounts
    .filter((a) => a.id !== used && a.status !== "needs-login" && agents.some((g) => g.id === a.kind))
    .sort((a, b) => Number(b.kind === thread.agent) - Number(a.kind === thread.agent));
};

/** Moves the thread to `account` (another agent starts from a summary), then goes on. */
const useContinueWith = (threadId: string): ((account: Account) => Promise<void>) => {
  const agents = useAgents();
  const thread = useThreadMeta(threadId);
  return async (account) => {
    const same = account.kind === thread?.agent;
    const model = agents.find((a) => a.id === account.kind)?.models[0]?.id;
    if (!same && model === undefined) return;
    const moved = same
      ? await setThreadAccount(threadId, account.id)
      : await setThreadAgent(threadId, { agent: account.kind, model: model!, effort: lastEffortFor(account.kind, model!), accountId: account.id });
    if (moved) await send(threadId, CONTINUE_TEXT);
  };
};

function AccountChoices({ threadId, accounts, picked, onPick }: { threadId: string; accounts: readonly Account[]; picked: string; onPick: (id: string) => void }) {
  const limits = usePlanLimits();
  const now = useMinuteNow(true);
  const agent = useThreadMeta(threadId)?.agent;
  const detail = (a: Account): string => {
    const five = limits?.rateLimits.find((l) => l.accountId === a.id && l.window === "five_hour");
    const left = five === undefined ? null : windowView(five, now).left;
    return [left === null ? null : a.kind === agent ? `${left}% of the 5-hour limit left` : `${left}% left`, a.kind === agent ? null : `${left === null ? "S" : "s"}tarts from a summary of this thread`].filter((t) => t !== null).join(", ");
  };
  return (
    <div role="radiogroup" aria-label="Account" className="flex flex-col gap-0.5 pl-8">
      {accounts.map((a) => (
        <ChoiceRow key={a.id} data-testid="turn-end-account" data-account={a.id} on={a.id === picked} title={accountLabel(a)} detail={detail(a)} onClick={() => onPick(a.id)} />
      ))}
    </div>
  );
}

const nameOf = (accounts: readonly Account[] | null, id: string | null | undefined): string => {
  const found = accounts?.find((a) => a.id === id);
  return found === undefined ? "This account" : accountLabel(found);
};

/** "its 5-hour limit": the window that opens again when this turn was told to wait until. */
const useLimitName = (accountId: string | null, resetsAt: string | null): string => {
  const window = usePlanLimits()?.rateLimits.find((l) => l.accountId === accountId && l.resetsAt === resetsAt)?.window;
  return window === "five_hour" ? "its 5-hour limit" : window?.startsWith("seven_day") === true ? "its weekly limit" : "its limit";
};

function LimitCard({ threadId, turn, marker, live }: { threadId: string; turn: TurnView; marker: TurnEndMarker; live: boolean }) {
  const [sending, run] = useSending<"with" | "at" | "on">();
  const accounts = useAccounts();
  const thread = useThreadMeta(threadId);
  const others = useOtherAccounts(threadId, turn.accountId);
  const [chosen, setChosen] = useState<string | null>(null);
  const goOn = useContinueWith(threadId);
  const picked = others.find((a) => a.id === chosen) ?? others[0];
  const accountId = turn.accountId ?? thread?.accountId ?? null;
  const limit = useLimitName(accountId, turn.failureResetsAt);
  const now = useMinuteNow(live);
  const at = turn.failureResetsAt;
  /** Still closed: going on in place waits for the time. */
  const opensAt = at !== null && Date.parse(at) > now ? resetTime(at) : null;
  const waits = thread?.queueResumesAt !== undefined;
  const offer = live && !waits && picked !== undefined;
  return (
    <EndCard
      icon="clock"
      tone="warning"
      testId="turn-error"
      kind={marker.kind}
      title={`${nameOf(accounts, accountId)} has reached ${limit}`}
      text={`${marker.text}${offer ? " You can go on now with another account; the thread and its files stay the same." : ""}`}
      below={offer ? <AccountChoices threadId={threadId} accounts={others} picked={picked.id} onPick={setChosen} /> : null}
    >
      {!live || waits ? null : (
        <>
          {offer ? (
            <Button data-testid="turn-continue-with" variant="primary" size="sm" disabled={sending !== null} loading={sending === "with"} onClick={() => run("with", () => goOn(picked))}>
              {`Continue with ${accountLabel(picked)}`}
            </Button>
          ) : null}
          {at === null || opensAt === null ? (
            <WaysOn threadId={threadId} turn={turn} second={offer} />
          ) : (
            <Button
              data-testid="turn-continue-at"
              variant={offer ? "chip" : "primary"}
              size="sm"
              disabled={sending !== null}
              loading={sending === "at"}
              onClick={() => run("at", () => queueMessage(threadId, turn.parts.length > 0 ? CONTINUE_TEXT : turn.userText, [], at))}
            >
              <Icon name="clock" size="sm" />
              {`Continue at ${opensAt}`}
            </Button>
          )}
        </>
      )}
    </EndCard>
  );
}

function SignedOutCard({ threadId, turn, live }: { threadId: string; turn: TurnView; live: boolean }) {
  const [sending, run] = useSending<"with" | "at" | "on">();
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const accounts = useAccounts();
  const thread = useThreadMeta(threadId);
  const id = turn.failureAccountId ?? thread?.accountId ?? null;
  const others = useOtherAccounts(threadId, id);
  const goOn = useContinueWith(threadId);
  const picked = others.find((a) => a.id === chosen) ?? others[0];
  const agentLabel = useAgents().find((a) => a.id === thread?.agent)?.label;
  const agent = agentLabel ?? "the agent";
  /** Signed out on the machine the thread works on: this Mac's own sign-in says nothing about it. */
  const there = thread?.move?.peer?.hostId ?? null;
  const machine = useMachines(there !== null)?.find((m) => m.id === there)?.name ?? "the other machine";
  const signedIn = there !== null || accounts?.find((a) => a.id === id)?.status === "ok";
  /** Sign in was pressed here: the thread goes on by itself once the account is back. */
  const [signingIn, setSigningIn] = useState(false);
  useEffect(() => {
    if (!signingIn || !signedIn || !live) return;
    setSigningIn(false);
    run("on", () => send(threadId, turn.parts.length > 0 ? CONTINUE_TEXT : turn.userText));
  }, [signingIn, signedIn, live]);
  const done = stepsDone(turn.parts);
  return (
    <div data-testid="login-required-card">
      <EndCard
        icon="key"
        tone="neutral"
        testId="turn-error"
        kind="failed"
        reason={turn.failureReason ?? undefined}
        title={there !== null ? `${agentLabel ?? "The agent"} is signed out on ${machine}` : `${nameOf(accounts, id)} is signed out`}
        text={`Sign in again and ${agent} goes on ${done === 0 ? "from here" : `from step ${done + 1}`}. Nothing is lost.`}
        below={choosing && picked !== undefined ? <AccountChoices threadId={threadId} accounts={others} picked={picked.id} onPick={setChosen} /> : null}
      >
        {choosing && picked !== undefined ? (
          <Button data-testid="turn-continue-with" variant="primary" size="sm" disabled={sending !== null} loading={sending === "with"} onClick={() => run("with", () => goOn(picked))}>
            {`Continue with ${accountLabel(picked)}`}
          </Button>
        ) : null}
        {id === null ? null : (
          <Button
            data-testid="login-required-open"
            variant={choosing || (live && signedIn) ? "chip" : "primary"}
            size="sm"
            onClick={() => {
              if (there !== null) {
                connectAgentsOn(there, { project: null, text: "", start: () => undefined, ...(thread !== undefined && isSignInAgent(thread.agent) ? { agent: thread.agent } : {}) });
                return;
              }
              setSigningIn(!signedIn);
              openAccountTerminal(id, "login");
            }}
          >
            Sign in
          </Button>
        )}
        {live && !choosing && picked !== undefined ? (
          <Button data-testid="turn-other-account" variant="chip" size="sm" onClick={() => setChoosing(true)}>
            Use another account
          </Button>
        ) : null}
        {live && signedIn ? <WaysOn threadId={threadId} turn={turn} /> : null}
      </EndCard>
    </div>
  );
}

const ICON: Readonly<Partial<Record<TurnEndMarker["kind"], readonly [IconName, Tone]>>> = {
  "app-restart": ["reload", "neutral"],
  watchdog: ["clock", "warning"],
  "no-reply": ["info", "neutral"],
};

/** The end of a turn that did not reply. `live`: the thread's last turn, which offers a way on. */
export function TurnEnd({ threadId, turn, marker, live: last }: { threadId: string; turn: TurnView; marker: TurnEndMarker; live: boolean }) {
  const details = useDetails(marker.details);
  const elsewhere = useThreadMeta(threadId)?.move !== undefined;
  const followed = useMoves(last && elsewhere).some((m) => m.away !== undefined && isOf(m, threadId));
  // On its way, or gone where this window can't write to it: there is no way on from here.
  // One on its way there is the way on already.
  const leaving = useLeaving(threadId).length > 0;
  const live = last && !leaving && (!elsewhere || (followed && !isRemoteWindow()));
  if (marker.kind === "stopped") {
    return (
      <div data-testid="turn-interrupted" data-kind="stopped" className="text-ui-base text-text-muted">
        {marker.title}
        {turn.interruptActor === null ? null : (
          <>
            {" "}
            <span data-testid="interrupt-actor">{actorLine(turn.interruptActor)}</span>
          </>
        )}
      </div>
    );
  }
  if (marker.kind === "rate-limited") return <LimitCard threadId={threadId} turn={turn} marker={marker} live={live} />;
  if (turn.failureReason === "account-login-required") return <SignedOutCard threadId={threadId} turn={turn} live={live} />;
  const [icon, tone] = ICON[marker.kind] ?? (["warning", "danger"] as const);
  const interrupted = marker.kind === "app-restart" || marker.kind === "watchdog";
  const removed = turn.failureReason === "account-removed";
  return (
    <EndCard
      icon={icon}
      tone={tone}
      testId={interrupted ? "turn-interrupted" : "turn-error"}
      kind={marker.kind}
      reason={turn.failureReason ?? undefined}
      title={marker.title}
      text={removed ? "This thread's account was removed. Pick another one in the composer." : marker.text}
      below={details.box}
    >
      {!live && turn.failureReason !== "sandbox-unavailable" && details.toggle === null ? null : (
        <>
          {turn.failureReason === "sandbox-unavailable" && (!elsewhere || followed) ? (
            <Button variant="chip" size="sm" onClick={() => requestSandboxToggle(threadId)}>
              {SANDBOX_SWITCH_LABEL}
            </Button>
          ) : null}
          {live ? <WaysOn threadId={threadId} turn={turn} /> : null}
          {details.toggle}
        </>
      )}
    </EndCard>
  );
}
