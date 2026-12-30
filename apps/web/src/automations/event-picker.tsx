import { callFields, type EventKind, type EventSource, type EventSources, type EventWho, type PullRequestWhen } from "@aftermath/contracts";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { BrandLogo } from "@/components/brand-logo";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { CopyButton } from "@/outside/outside-dialogs";
import { ConnectForgeButton, ForgeTile, forgeLogo } from "@/settings/connect-forge";
import { openSettingsTab } from "@/settings/settings-store";
import { EVENT_ICON } from "./arrivals-store";
import { channelsOf, draftOf, type EventDraft, repoOf } from "./event-draft";

/*
 * "When something happens" in the automation form: a Slack message, a new issue, a pull request or
 * a webhook. One tile each, then only the rows that kind needs.
 */

const TILES: ReadonlyArray<{ readonly kind: EventKind; readonly label: string }> = [
  { kind: "slack", label: "Slack" },
  { kind: "issue", label: "New issue" },
  { kind: "pull-request", label: "Pull request" },
  { kind: "webhook", label: "Webhook" },
];
/** Where the owner lets the GitHub CLI's app see an organization's repositories. */
export const GITHUB_ACCESS_URL = "https://github.com/settings/connections/applications/178c6fc778ccc68e1d6a";
const LOOK_AGAIN_MS = 3000;

export const openWeb = (url: string): void => void window.open(url, "_blank", "noopener,noreferrer");
/** Sends the browser to Slack; why not, when it cannot. */
export const connectSlack = async (): Promise<string | null> => {
  const r = await call((c) => c.ConnectSlack({}));
  if (!r.ok) return "Aftermath's server did not answer. Try again.";
  openWeb(r.value.url);
  return null;
};

/** What a project's automations can start from; read again while `again` (Slack is being connected) and until where its repository lives is. */
export function useEventSources(projectId: string, on: boolean, again: boolean): EventSources | null {
  const [read, setRead] = useState<{ readonly projectId: string; readonly sources: EventSources } | null>(null);
  const unconnected = read?.projectId === projectId && read.sources.repoProblem === "place";
  useEffect(() => {
    if (!on) return;
    let live = true;
    const look = () =>
      void call((c) => c.ReadEventSources({ projectId })).then((r) => {
        if (live && r.ok) setRead({ projectId, sources: r.value });
      });
    look();
    const timer = again || unconnected ? setInterval(look, LOOK_AGAIN_MS) : undefined;
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [projectId, on, again, unconnected]);
  return read?.projectId === projectId ? read.sources : null;
}

function Line({ label, hint, children }: { readonly label: string; readonly hint?: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-11 items-center gap-3 py-1.5 pr-2.5 pl-3.5">
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-ui-base font-medium text-text">{label}</span>
        {hint === undefined ? null : <span className="text-ui-sm text-text-muted">{hint}</span>}
      </span>
      {children}
    </div>
  );
}

const PICK = "h-8 w-auto max-w-72 border-0 bg-transparent px-2 text-ui-base shadow-none hover:bg-s3-fill";

function Choice<T extends string>({ label, testId, value, options, onChange }: { readonly label: string; readonly testId: string; readonly value: T; readonly options: ReadonlyArray<readonly [T, string]>; readonly onChange: (v: T) => void }) {
  return (
    <Line label={label}>
      <Select value={value} onValueChange={(v) => onChange(v as T)}>
        <SelectTrigger data-testid={testId} aria-label={label} className={PICK}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {options.map(([id, text]) => (
            <SelectItem key={id} value={id}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Line>
  );
}

function Toggle({ label, hint, testId, on, onChange }: { readonly label: string; readonly hint?: string; readonly testId: string; readonly on: boolean; readonly onChange: (on: boolean) => void }) {
  return (
    <Line label={label} hint={hint}>
      <Switch data-testid={testId} aria-label={label} checked={on} onCheckedChange={onChange} />
    </Line>
  );
}

/** Something to do first: its mark, what and why in a few words, one button. */
function First({ icon, mark, title, hint, children }: { readonly icon: IconName; readonly mark?: ReactNode; readonly title: string; readonly hint: string; readonly children?: ReactNode }) {
  return (
    <SectionGroup data-testid="event-first">
      <div className="flex min-h-15 items-center gap-3 px-3.5 py-2.5">
        {mark ?? (
          <span aria-hidden="true" className="inline-flex size-8 shrink-0 items-center justify-center rounded-tile bg-s3-fill text-text">
            <Icon name={icon} size="sm" />
          </span>
        )}
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-ui-base font-medium text-text">{title}</span>
          <span className="text-ui-sm text-text-muted">{hint}</span>
        </span>
        {children}
      </div>
    </SectionGroup>
  );
}

const SignIn = ({ icon }: { readonly icon: IconName }) => (
  <First icon={icon} title="Sign in to Aftermath" hint="Messages wait there while your Mac sleeps.">
    <Button variant="primary" size="row" className="px-3" onClick={() => openSettingsTab("accounts")}>
      Sign in
    </Button>
  </First>
);

function SlackRows({ draft, sources, saved, bot, connecting, onConnecting, onChange }: Rows & { readonly connecting: boolean; readonly onConnecting: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const channels = channelsOf(sources, saved);
  const connect = async () => {
    onConnecting();
    setError(await connectSlack());
  };
  if (sources !== null && !sources.account) return <SignIn icon="slack" />;
  if (sources?.slack.state === "off") return <First icon="slack" title="Slack is not ready yet" hint="This version of Aftermath's server cannot connect to it." />;
  if (sources?.slack.state === "signed-out") {
    return connecting ? (
      <First icon="slack" title="Finish in your browser" hint={error ?? "Choose the workspace, then come back."}>
        {error === null ? <Spinner className="size-3.5 text-text-muted" /> : null}
        <Button data-testid="event-slack-again" variant="secondary" size="row" className="px-3" onClick={() => void connect()}>
          Open again
        </Button>
      </First>
    ) : (
      <First icon="slack" title="Connect Slack" hint="Aftermath sees only the channels you add it to.">
        <Button data-testid="event-slack-connect" variant="primary" size="row" className="px-3" onClick={() => void connect()}>
          Connect
        </Button>
      </First>
    );
  }
  if (channels.length === 0) {
    return (
      <First icon="slack" title={`${sources?.slack.workspace || "Slack"} is connected`} hint="Now add Aftermath to a channel there: type /invite @Aftermath.">
        <Spinner className="size-3.5 text-text-muted" />
      </First>
    );
  }
  const name = channels.find((c) => c.id === draft.channelId)?.name;
  return (
    <SectionGroup>
      <Line label="Channel">
        <Combobox
          data-testid="event-channel"
          aria-label="Channel"
          size="sm"
          icon="channel"
          className={PICK}
          placeholder="Choose"
          searchPlaceholder="Search channels…"
          emptyText="Aftermath is not in that channel"
          options={channels.map((c) => ({ value: c.id, label: c.name, icon: "channel" as const }))}
          value={draft.channelId ?? ""}
          onValueChange={(channelId) => onChange({ channelId })}
        />
      </Line>
      <Choice label="When" testId="event-slack-when" value={draft.every ? "every" : "mention"} options={[["mention", "Someone mentions @Aftermath"], ["every", "Any new message"]]} onChange={(v) => onChange({ every: v === "every" })} />
      <Choice label="Who can start it" testId="event-who" value={draft.who.slack} options={[["everyone", name === undefined ? "Everyone there" : `Everyone in #${name}`], ["me", "Only me"]]} onChange={(slack) => onChange({ who: { ...draft.who, slack } })} />
      {bot === true || draft.who.slack === "me" ? null : <AskFirst draft={draft} onChange={onChange} />}
    </SectionGroup>
  );
}

interface Rows {
  readonly draft: EventDraft;
  readonly sources: EventSources | null;
  readonly saved: EventSource | undefined;
  readonly onChange: (change: Partial<EventDraft>) => void;
  /** A bot's start: it only looks and tells, so nothing is asked before it starts. */
  readonly bot?: boolean | undefined;
}

const AskFirst = ({ draft, onChange }: Pick<Rows, "draft" | "onChange">) => (
  <Toggle label="Ask me before it starts" hint="For anyone else’s message" testId="event-ask-first" on={draft.askFirst} onChange={(askFirst) => onChange({ askFirst })} />
);

const ISSUE_WHO: ReadonlyArray<readonly [EventWho, string]> = [["project", "People on the project"], ["me", "Only me"], ["everyone", "Anyone"]];
const PULL_REQUEST_WHO: ReadonlyArray<readonly [EventWho, string]> = [["me", "My pull requests"], ["project", "People on the project"], ["everyone", "Anyone’s"]];
const WHEN: ReadonlyArray<readonly [PullRequestWhen, string]> = [["check-fails", "A check fails"], ["opened", "It opens"], ["changes-requested", "Changes are requested"]];
const ANY_LABEL = "__any";

function RepoRows({ kind, draft, sources, saved, bot, onChange }: Rows & { readonly kind: "issue" | "pull-request" }) {
  const repo = repoOf(sources, saved);
  if (repo === null) {
    if (sources === null) return <Loading />;
    if (sources.repoProblem === "access") {
      return (
        <First icon="github" title="Aftermath can’t see the repository" hint="Its owner has to let the GitHub CLI in.">
          <Button variant="secondary" size="row" className="px-3" onClick={() => openWeb(GITHUB_ACCESS_URL)}>
            Give access
          </Button>
        </First>
      );
    }
    const { place } = sources;
    if (sources.repoProblem === "place" && place !== undefined) {
      return (
        <First icon="github" mark={<ForgeTile kind={place.kind} name={place.name} className="size-8" />} title={`Connect ${place.name}`} hint={`This project lives on ${place.host}.`}>
          <ConnectForgeButton place={place} variant="secondary" size="row" className="px-3" onConnected={() => undefined} />
        </First>
      );
    }
    return sources.repoProblem === "github" ? (
      <First icon="github" title="Sign in to GitHub" hint="Run gh auth login in a terminal, then come back." />
    ) : (
      <First icon="github" title="Not online yet" hint="This project has no repository on GitHub or another server." />
    );
  }
  const who = draft.who[kind];
  const labels = [...new Set([...(draft.label === null ? [] : [draft.label]), ...(sources?.labels ?? [])])];
  return (
    <SectionGroup>
      <Line label="Repository">
        <span data-testid="event-repo" className="flex min-w-0 items-center gap-1.5 px-2 text-ui-base text-text">
          <BrandLogo id={sources?.place === undefined ? "github" : forgeLogo(sources.place.kind, sources.place.name)} size="sm" />
          <span className="truncate">{repo}</span>
        </span>
      </Line>
      {kind === "issue" ? (
        <Line label="Only with a label">
          <Combobox
            data-testid="event-label"
            aria-label="Only with a label"
            size="sm"
            className={PICK}
            searchPlaceholder="Search labels…"
            emptyText="No labels match"
            options={[{ value: ANY_LABEL, label: "Any issue" }, ...labels.map((l) => ({ value: l, label: l, icon: "tag" as const }))]}
            value={draft.label ?? ANY_LABEL}
            onValueChange={(v) => onChange({ label: v === ANY_LABEL ? null : v })}
          />
        </Line>
      ) : (
        <Choice label="When" testId="event-pr-when" value={draft.when} options={WHEN} onChange={(when) => onChange({ when })} />
      )}
      <Choice
        label={kind === "issue" ? "Who can start it" : "Whose"}
        testId="event-who"
        value={who}
        options={kind === "issue" ? ISSUE_WHO : PULL_REQUEST_WHO}
        onChange={(v) => onChange({ who: { ...draft.who, [kind]: v } })}
      />
      {kind === "issue" ? null : <Toggle label="Skip drafts" testId="event-skip-drafts" on={draft.skipDrafts} onChange={(skipDrafts) => onChange({ skipDrafts })} />}
      {bot === true || who === "me" ? null : <AskFirst draft={draft} onChange={onChange} />}
    </SectionGroup>
  );
}

const Loading = () => (
  <div className="flex h-11 items-center gap-2 px-1 text-ui-sm text-text-muted">
    <Spinner className="size-3.5" />
    Looking
  </div>
);

/** A call's first plain fields, or its text. */
export function CallBody({ body }: { readonly body: string }) {
  const fields = callFields(body);
  if (fields.length === 0) return <pre className="m-0 line-clamp-4 font-mono text-ui-sm whitespace-pre-wrap text-text-muted [overflow-wrap:anywhere]">{body.trim() === "" ? "Nothing in it" : body.slice(0, 600)}</pre>;
  return (
    <dl className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 font-mono text-ui-sm">
      {fields.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="max-w-40 truncate text-text">{k}</dt>
          <dd className="m-0 truncate text-text-muted">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function WebhookRows({ draft, sources, saved, error, onChange }: Rows & { readonly error: string | null }) {
  const [shown, setShown] = useState(false);
  const [first, setFirst] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const hook = draft.webhook;
  const id = hook?.hookId;
  const waits = saved === undefined && id !== undefined && first === null;
  useEffect(() => {
    if (!waits) return;
    let live = true;
    const timer = setInterval(
      () =>
        void call((c) => c.ReadWebhookCall({ hookId: id })).then((r) => {
          if (live && r.ok && r.value !== null) setFirst(r.value.body);
        }),
      LOOK_AGAIN_MS,
    );
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [waits, id]);
  if (sources !== null && !sources.account && hook === null) return <SignIn icon="webhook" />;
  if (hook === null) return error === null ? <Loading /> : <First icon="webhook" title="Could not make an address" hint={error} />;
  const renew = async () => {
    const r = await call((c) => c.NewWebhookSecret({ hookId: hook.hookId }));
    setFailed(!r.ok);
    if (r.ok) onChange({ webhook: { ...hook, secret: r.value.secret } });
  };
  return (
    <>
      <SectionGroup>
        <div className="flex min-h-11 items-center gap-3 py-1.5 pr-2.5 pl-3.5">
          <code data-testid="event-webhook-url" title={hook.url} className="min-w-0 flex-1 truncate font-mono text-ui-sm text-text">
            {hook.url}
          </code>
          <CopyButton label="Copy address" text={hook.url} />
        </div>
        {first !== null ? null : (
          <Line label="Secret" hint={failed ? "That did not work. Try again." : shown && hook.secret !== null ? <code data-testid="event-webhook-secret" className="font-mono select-all [overflow-wrap:anywhere]">{hook.secret}</code> : "Send it with every call. Calls without it are refused."}>
            {hook.secret === null ? (
              <Button data-testid="event-webhook-renew" variant="quiet" size="row" className="px-2.5" onClick={() => void renew()}>
                Make a new one
              </Button>
            ) : (
              <>
                <Button variant="quiet" size="row" className="px-2.5" onClick={() => setShown(!shown)}>
                  {shown ? "Hide" : "Show"}
                </Button>
                <CopyButton label="Copy" text={hook.secret} />
              </>
            )}
          </Line>
        )}
      </SectionGroup>
      {saved !== undefined ? null : first === null ? (
        <div className="flex items-center gap-2 px-1 text-ui-sm text-text-muted">
          <Spinner className="size-3" />
          Waiting for a first call. You can create it now too.
        </div>
      ) : (
        <SectionGroup data-testid="event-first-call">
          <div className="flex h-11 items-center gap-2 px-3.5 text-ui-base font-medium text-text">
            <Icon name="success" size="sm" aria-hidden="true" className="text-ok" />
            <span className="flex-1">First call received</span>
            <span className="text-ui-sm font-normal text-text-muted">now</span>
          </div>
          <div className="px-3.5 py-3">
            <CallBody body={first} />
          </div>
        </SectionGroup>
      )}
    </>
  );
}

/** A webhook that is there already: its address, and a new secret. */
export function SavedWebhook({ event }: { readonly event: EventSource }) {
  const [draft, setDraft] = useState(() => draftOf(event));
  return <WebhookRows draft={draft} sources={null} saved={event} error={null} onChange={(next) => setDraft((was) => ({ ...was, ...next }))} />;
}

const PLACE: Readonly<Record<EventKind, string>> = { slack: "Slack", issue: "New issue", "pull-request": "Pull request", webhook: "Webhook" };

export function EventPicker({ draft, sources, saved, bot, connecting, onConnecting, onChange }: Rows & { readonly connecting: boolean; readonly onConnecting: () => void }) {
  // A saved one says what it is in one line until the owner changes it.
  const [changing, setChanging] = useState(saved === undefined);
  const [error, setError] = useState<string | null>(null);
  const label = useId();
  const making = useRef(false);
  const makeWebhook = useCallback(async () => {
    if (making.current) return;
    making.current = true;
    setError(null);
    const r = await call((c) => c.MakeWebhook({}));
    making.current = false;
    if (r.ok) onChange({ webhook: r.value });
    else setError("reason" in r.error && r.error.reason === "full" ? "This account has as many as it may." : "Aftermath's server did not answer. Choose Webhook again.");
  }, [onChange]);
  const choose = (kind: EventKind) => {
    onChange({ kind });
    if (kind === "webhook" && draft.webhook === null) void makeWebhook();
  };
  const rows = { draft, sources, saved, bot, onChange };
  // A bot's kind was chosen in its panel's list.
  useEffect(() => {
    if (bot === true && draft.kind === "webhook" && draft.webhook === null) void makeWebhook();
  }, [bot, draft.kind, draft.webhook, makeWebhook]);
  return (
    <div className="flex flex-col gap-2">
      {bot === true ? null : changing ? (
        <div role="radiogroup" aria-label="What starts it" className="grid grid-cols-4 gap-2">
          {TILES.map((t) => {
            const on = draft.kind === t.kind;
            return (
              <button
                key={t.kind}
                type="button"
                role="radio"
                aria-checked={on}
                data-testid={`event-${t.kind}`}
                onClick={() => choose(t.kind)}
                className={cn(
                  "flex h-19 flex-col items-center justify-center gap-2 rounded-lg bg-s3-fill text-ui-sm font-medium text-text outline-none hover:bg-s3-fill-2 focus-visible:ring-3 focus-visible:ring-ring/50",
                  on && "ring-1 ring-text",
                )}
              >
                <Icon name={EVENT_ICON[t.kind]} size="md" aria-hidden="true" />
                {t.label}
              </button>
            );
          })}
        </div>
      ) : draft.kind === null ? null : (
        <div className="flex h-9 items-center gap-2 px-1 text-ui-base font-medium text-text" id={label}>
          <Icon name={EVENT_ICON[draft.kind]} size="sm" aria-hidden="true" />
          <span className="flex-1">{PLACE[draft.kind]}</span>
          <Button data-testid="event-change" variant="quiet" size="row" className="px-2.5" onClick={() => setChanging(true)}>
            Change
          </Button>
        </div>
      )}
      {draft.kind === "slack" ? (
        <SlackRows {...rows} connecting={connecting} onConnecting={onConnecting} />
      ) : draft.kind === "webhook" ? (
        <WebhookRows {...rows} error={error} />
      ) : draft.kind === null ? null : (
        <RepoRows {...rows} kind={draft.kind} />
      )}
    </div>
  );
}

export const eventFoot = (kind: EventKind, agent: string): string =>
  ({
    slack: `${agent} answers in the same Slack thread.`,
    issue: "Checks for new issues every minute.",
    "pull-request": "Up to 3 tries for one pull request.",
    webhook: "Calls wait while your Mac sleeps.",
  })[kind];
