import { ACCOUNT_PUSH_SEND_PATH, normalizePermissions, type Permission } from "@aftermath/contracts";
import { type PushAnswer, pushAnswer, type PushSend } from "../auth/account-client.js";
import type { Cover } from "../bots/cover-host.js";

/*
 * Cloud 3: a cloud host's side of its control plane (the auth Worker's `POST /cloud/host/heartbeat`).
 * Only on a managed host (`AFTERMATH_CONTROL_TOKEN` set by the control plane as a provider secret).
 *
 * About once a minute it says whether anything is happening (a turn, a test, a schedule, a person
 * using it) and when the next schedule is due, so the control plane can let it sleep when idle and
 * wake it for that schedule; and what its agents spent per account and model (the agents' own cost
 * figures, billed to the user's own API key). Health only: never code, chats or keys.
 *
 * Spend is reported exactly once: a report keeps its `seq` until the control plane acknowledged it,
 * and a resent report with the same `seq` adds nothing there. The answer says which spend limits are
 * reached: `blockedFor(accountId)` tells the run starter not to start new runs for that account until
 * the period resets (runs already going finish).
 */

export interface SpendEntry {
  readonly accountId: string;
  readonly model: string;
  readonly usd: number;
}

/**
 * What a finished turn spent, as the host knows it: `accountId` is the remote member who started it
 * (an admitted account), or null for a turn nobody remote started (the host's own schedule, a board
 * run): that spend is the host owner's. `model` is the turn's primary model.
 */
export interface TurnSpend {
  readonly accountId: string | null;
  readonly model: string;
  readonly usd: number;
}

export interface LimitReached {
  readonly accountId: string | null;
  readonly period: "daily" | "weekly" | "monthly";
  readonly limitUsd: number;
  readonly spentUsd: number;
  readonly resetsAt: number;
}

export interface ControlAnswer {
  readonly idleMinutes: number;
  /**
   * The accounts this host admits. Cloud 4: each with its permissions and its projects here
   * (`null`: every project, an owner); an older control plane sends neither (`permissions` empty,
   * `projects` null).
   */
  readonly members: readonly {
    readonly accountId: string;
    readonly role: string;
    readonly permissions: readonly Permission[];
    readonly projects: readonly string[] | null;
  }[];
  readonly limitsReached: readonly LimitReached[];
  /**
   * The control plane's switch for "Sign in with your Claude account" on managed hosts (off by
   * default; turned on only once Anthropic approved that use: see the research doc). Anything but
   * `true` is off.
   */
  readonly subscriptionSignIn: boolean;
  /** How many agents the host's package runs at once (undefined: no limit). */
  readonly agentsAtOnce?: number | undefined;
  /**
   * Cloud 4: the control plane sent a roster (every member carries `permissions` and `projects`,
   * possibly empty). False for an older control plane: the host then leaves its access table alone.
   */
  readonly hasRoster: boolean;
  /**
   * Cloud 4d: the team's policy as the control plane signed it (a `team-policy+jwt`, checked by the
   * host before use); null when the team set none; undefined on a personal host or from an older
   * control plane.
   */
  readonly policy?: string | null | undefined;
  /** The team that owns this host (undefined: a personal host, or an older control plane). */
  readonly teamId?: string | undefined;
  /** The Macs whose bots go on here while they are off (`bots/cover-host.ts`). */
  readonly covers: ReadonlyArray<Cover>;
}

export interface Activity {
  readonly active: boolean;
  /** The next scheduled run (Unix s), or null. */
  readonly nextWakeAt: number | null;
}

export type ControlFetch = (input: string, init: RequestInit) => Promise<Response>;

export const HEARTBEAT_EVERY_MS = 60 * 1000;
const TIMEOUT_MS = 10 * 1000;
const HTTP_GONE = 410;

export interface ControlClient {
  /** Adds what a finished turn spent; attributed and sent with the next heartbeat. */
  readonly addSpend: (entry: TurnSpend) => void;
  /**
   * Who a turn's spend counts for: `accountId` when the control plane admits that account here,
   * else the host's owner; undefined before the first answer (the owner is not known yet).
   */
  readonly accountFor: (accountId: string | null) => string | undefined;
  /** One heartbeat now: true when the control plane answered. */
  readonly beat: () => Promise<boolean>;
  /** The reached limit that holds back new runs for `accountId` (or every account), if any. */
  readonly blockedFor: (accountId: string | null) => LimitReached | undefined;
  /** The last answer (undefined before the first). */
  readonly last: () => ControlAnswer | undefined;
  /** True once the control plane said this host was removed (410): it stops reporting. */
  readonly removed: () => boolean;
  /** One push to a phone of an account this host admits; undefined when the control plane did not answer. */
  readonly push: (push: PushSend) => Promise<PushAnswer | undefined>;
  /** One request to the control plane as this host (`/cloud/host/…`); undefined: no answer. */
  readonly request: (method: "GET" | "POST", path: string, body?: unknown) => Promise<{ readonly status: number; readonly body: Readonly<Record<string, unknown>> } | undefined>;
}

const coverOf = (raw: unknown): ReadonlyArray<Cover> => {
  const c = raw as Partial<Cover> | null;
  if (c === null || typeof c !== "object" || typeof c.macId !== "string" || typeof c.pub !== "string" || typeof c.version !== "number" || typeof c.off !== "boolean" || typeof c.seenAt !== "number") return [];
  return [{ macId: c.macId, pub: c.pub, version: c.version, off: c.off, seenAt: c.seenAt }];
};

const answerOf = (body: unknown): ControlAnswer | undefined => {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== "object" || typeof b.idleMinutes !== "number") return undefined;
  const members = Array.isArray(b.members)
    ? b.members.flatMap((m) => {
        const v = m as Record<string, unknown> | null;
        if (v === null || typeof v.accountId !== "string" || typeof v.role !== "string") return [];
        const permissions = Array.isArray(v.permissions) ? normalizePermissions(v.permissions) : [];
        const projects = Array.isArray(v.projects) ? v.projects.filter((p): p is string => typeof p === "string") : null;
        return [{ accountId: v.accountId, role: v.role, permissions, projects }];
      })
    : [];
  const limitsReached = Array.isArray(b.limitsReached)
    ? b.limitsReached.flatMap((l): LimitReached[] => {
        const v = l as Record<string, unknown> | null;
        if (v === null || !["daily", "weekly", "monthly"].includes(v.period as string)) return [];
        if (typeof v.limitUsd !== "number" || typeof v.spentUsd !== "number" || typeof v.resetsAt !== "number") return [];
        return [{ accountId: typeof v.accountId === "string" ? v.accountId : null, period: v.period as LimitReached["period"], limitUsd: v.limitUsd, spentUsd: v.spentUsd, resetsAt: v.resetsAt }];
      })
    : [];
  const hasRoster =
    Array.isArray(b.members) &&
    b.members.length > 0 &&
    b.members.every((m) => m !== null && typeof m === "object" && Array.isArray((m as Record<string, unknown>).permissions) && "projects" in (m as object));
  const owner = b.owner as Record<string, unknown> | null | undefined;
  const teamId = owner !== null && typeof owner === "object" && owner.kind === "team" && typeof owner.id === "string" ? owner.id : undefined;
  const policy = typeof b.policy === "string" ? b.policy : b.policy === null ? null : undefined;
  return { idleMinutes: b.idleMinutes, members, limitsReached, hasRoster, policy, teamId, covers: Array.isArray(b.covers) ? b.covers.flatMap(coverOf) : [], subscriptionSignIn: b.subscriptionSignIn === true, agentsAtOnce: typeof b.agentsAtOnce === "number" && b.agentsAtOnce >= 1 ? b.agentsAtOnce : undefined };
};

export const makeControlClient = (opts: {
  /** The auth Worker (`AFTERMATH_AUTH_URL`). */
  readonly authUrl: string;
  /** `AFTERMATH_CONTROL_TOKEN`. */
  readonly token: string;
  /** Whether anything is happening now, and the next schedule's time (Unix s) if one is set. */
  readonly activity: () => Activity | Promise<Activity>;
  /** This host's public Noise key, once its endpoint is up: with it the account's Macs and phones find it. */
  readonly noisePub?: () => string | undefined;
  readonly fetch?: ControlFetch;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
  /** Cloud 4: each answer (the team's roster), after it was taken. */
  readonly onAnswer?: (answer: ControlAnswer) => void;
}): ControlClient => {
  const doFetch: ControlFetch = opts.fetch ?? ((input, init) => fetch(input, init));
  const now = opts.now ?? Date.now;
  /** Spend not yet in a report. */
  let fresh = new Map<string, SpendEntry>();
  /** Spend that cannot be attributed yet (no answer from the control plane so far). */
  let waiting: TurnSpend[] = [];
  /** The report in flight or unacknowledged: resent as is (same seq) until the control plane answers. */
  let pending: { seq: number; spend: SpendEntry[] } | undefined;
  let lastSeq = 0;
  let answer: ControlAnswer | undefined;
  let gone = false;

  const accountFor = (accountId: string | null): string | undefined => {
    if (answer === undefined) return undefined;
    if (accountId !== null && answer.members.some((m) => m.accountId === accountId)) return accountId;
    return answer.members.find((m) => m.role === "owner")?.accountId;
  };

  const MODEL = /^[A-Za-z0-9._:@/-]{1,100}$/;
  const add = (e: TurnSpend): boolean => {
    const account = accountFor(e.accountId);
    if (account === undefined) return false;
    const model = MODEL.test(e.model) ? e.model : "unknown";
    const key = `${account}\u0000${model}`;
    const had = fresh.get(key);
    fresh.set(key, { accountId: account, model, usd: (had?.usd ?? 0) + e.usd });
    return true;
  };

  const addSpend = (e: TurnSpend) => {
    if (!(e.usd > 0) || !Number.isFinite(e.usd)) return;
    if (!add(e)) waiting.push(e);
  };

  const report = async (): Promise<boolean> => {
    if (gone) return false;
    if (pending === undefined && fresh.size > 0) {
      // Growing across restarts too: the wall clock, never below the last one used.
      lastSeq = Math.max(lastSeq + 1, now());
      pending = { seq: lastSeq, spend: [...fresh.values()] };
      fresh = new Map();
    }
    let activity: Activity;
    try {
      activity = await opts.activity();
    } catch {
      activity = { active: true, nextWakeAt: null };
    }
    const { active, nextWakeAt } = activity;
    const noisePub = opts.noisePub?.();
    const body = { active, nextWakeAt, ...(noisePub === undefined ? {} : { noisePub }), ...(pending === undefined ? {} : { seq: pending.seq, spend: pending.spend }) };
    let response: Response;
    try {
      response = await doFetch(`${opts.authUrl}/cloud/host/heartbeat`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      opts.log?.("[cloud] the control plane did not answer");
      return false;
    }
    if (response.status === HTTP_GONE) {
      gone = true;
      opts.log?.("[cloud] the control plane says this host was removed");
      return false;
    }
    if (!response.ok) {
      // A refused report (400) would be refused again: drop its spend rather than block every heartbeat.
      if (response.status === 400) pending = undefined;
      opts.log?.(`[cloud] heartbeat refused (${response.status})`);
      return false;
    }
    pending = undefined;
    const answered = answerOf(await response.json().catch(() => null));
    answer = answered ?? answer;
    if (answered !== undefined) {
      try {
        opts.onAnswer?.(answered);
      } catch {
        opts.log?.("[cloud] the team's roster could not be applied");
      }
    }
    // Spend from before the first answer: the owner is known now.
    if (waiting.length > 0) waiting = waiting.filter((e) => !add(e));
    return true;
  };

  /** One report at a time: a call during one joins it, so no report's spend is dropped by another's answer. */
  let running: Promise<boolean> | undefined;
  const beat = (): Promise<boolean> => {
    running ??= report().finally(() => {
      running = undefined;
    });
    return running;
  };

  const blockedFor = (accountId: string | null): LimitReached | undefined => {
    const nowS = Math.floor(now() / 1000);
    return answer?.limitsReached.find((l) => l.resetsAt > nowS && (l.accountId === null || (accountId !== null && l.accountId === accountId)));
  };

  const push = async (message: PushSend): Promise<PushAnswer | undefined> => {
    try {
      const response = await doFetch(`${opts.authUrl}${ACCOUNT_PUSH_SEND_PATH}`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      return await pushAnswer(response);
    } catch {
      return undefined;
    }
  };

  const request: ControlClient["request"] = async (method, path, body) => {
    try {
      const response = await doFetch(`${opts.authUrl}/cloud/host${path}`, {
        method,
        headers: { authorization: `Bearer ${opts.token}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS * 3),
      });
      return { status: response.status, body: ((await response.json().catch(() => null)) as Readonly<Record<string, unknown>> | null) ?? {} };
    } catch {
      return undefined;
    }
  };

  return { push, request, addSpend, accountFor, beat, blockedFor, last: () => answer, removed: () => gone };
};

/** Beats now and then every `everyMs` (one at a time) until stopped or the host is removed. */
export const startHeartbeat = (client: ControlClient, everyMs: number = HEARTBEAT_EVERY_MS): (() => void) => {
  let busy = false;
  const tick = () => {
    if (busy || client.removed()) return;
    busy = true;
    void client.beat().finally(() => {
      busy = false;
    });
  };
  tick();
  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
};

/** The words a held-back run shows (the card's or chat's notice). */
export const limitNotice = (l: LimitReached): string => {
  const period = l.period === "daily" ? "today's" : l.period === "weekly" ? "this week's" : "this month's";
  const until = new Date(l.resetsAt * 1000).toISOString().replace("T", " ").slice(0, 16);
  return `${l.accountId === null ? "The" : "Your"} spend limit for ${period} runs is reached ($${l.spentUsd.toFixed(2)} of $${l.limitUsd.toFixed(2)}). New runs start again at ${until} UTC.`;
};

/**
 * The chat service's spend hooks on a managed host: a turn may start unless a reached limit covers
 * whom it counts for (the member who started it, else the host's owner); its cost goes to the
 * control plane for that same account.
 */
export const spendHooks = (control: ControlClient) => ({
  gate: ({ accountId }: { readonly accountId: string | undefined }): string | null => {
    const reached = control.blockedFor(control.accountFor(accountId ?? null) ?? null);
    return reached === undefined ? null : limitNotice(reached);
  },
  spent: (s: { readonly accountId: string | undefined; readonly model: string; readonly usd: number }): void =>
    control.addSpend({ accountId: s.accountId ?? null, model: s.model, usd: s.usd }),
  agentsAtOnce: (): number | undefined => control.last()?.agentsAtOnce,
});
