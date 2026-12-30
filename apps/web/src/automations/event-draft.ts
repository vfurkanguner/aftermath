import type { EventKind, EventSource, EventSources, EventWho, PullRequestWhen } from "@aftermath/contracts";

/* What the owner picks as an automation's start, before it is one. Pure. */

export interface EventDraft {
  readonly kind: EventKind | null;
  readonly channelId: string | null;
  readonly every: boolean;
  readonly label: string | null;
  readonly when: PullRequestWhen;
  readonly skipDrafts: boolean;
  readonly askFirst: boolean;
  /** Whose starts it, for each kind: what fits one does not fit another. */
  readonly who: { readonly slack: "me" | "everyone"; readonly issue: EventWho; readonly "pull-request": EventWho };
  /** `secret`: told once, when it is made. */
  readonly webhook: { readonly hookId: string; readonly url: string; readonly secret: string | null } | null;
}

export const draftOf = (event: EventSource | undefined): EventDraft => {
  const draft: EventDraft = {
    kind: event?.kind ?? null,
    channelId: null,
    every: false,
    label: null,
    when: "check-fails",
    skipDrafts: true,
    askFirst: true,
    who: { slack: "everyone", issue: "project", "pull-request": "me" },
    webhook: null,
  };
  switch (event?.kind) {
    case "slack":
      return { ...draft, channelId: event.channelId, every: event.every, askFirst: event.askFirst, who: { ...draft.who, slack: event.who } };
    case "issue":
      return { ...draft, label: event.label, askFirst: event.askFirst, who: { ...draft.who, issue: event.who } };
    case "pull-request":
      return { ...draft, when: event.when, skipDrafts: event.skipDrafts, askFirst: event.askFirst, who: { ...draft.who, "pull-request": event.who } };
    case "webhook":
      return { ...draft, webhook: { hookId: event.hookId, url: event.url, secret: null } };
    default:
      return draft;
  }
};

/** The project's repository; a saved automation keeps its own when it cannot be read now. */
export const repoOf = (sources: EventSources | null, saved: EventSource | undefined): string | null => sources?.repo ?? (saved !== undefined && "repo" in saved ? saved.repo : null);

export const channelsOf = (sources: EventSources | null, saved: EventSource | undefined): ReadonlyArray<{ readonly id: string; readonly name: string }> => {
  const channels = sources?.slack.channels ?? [];
  return saved?.kind !== "slack" || channels.some((c) => c.id === saved.channelId) ? channels : [{ id: saved.channelId, name: saved.channelName }, ...channels];
};

/** The start as it is saved; null while something is missing. */
export const eventOf = (draft: EventDraft, sources: EventSources | null, saved: EventSource | undefined): EventSource | null => {
  const repo = repoOf(sources, saved);
  switch (draft.kind) {
    case "slack": {
      const channel = channelsOf(sources, saved).find((c) => c.id === draft.channelId);
      return channel === undefined ? null : { kind: "slack", channelId: channel.id, channelName: channel.name, every: draft.every, who: draft.who.slack, askFirst: draft.askFirst };
    }
    case "issue":
      return repo === null ? null : { kind: "issue", repo, label: draft.label, who: draft.who.issue, askFirst: draft.askFirst };
    case "pull-request":
      return repo === null ? null : { kind: "pull-request", repo, when: draft.when, who: draft.who["pull-request"], skipDrafts: draft.skipDrafts, askFirst: draft.askFirst };
    case "webhook":
      return draft.webhook === null ? null : { kind: "webhook", hookId: draft.webhook.hookId, url: draft.webhook.url };
    default:
      return null;
  }
};
