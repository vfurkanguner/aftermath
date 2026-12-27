import {
  type Account,
  type AccountKind,
  accountLabel,
  accountSignedIn,
  FIVE_HOUR_MODEL_WINDOW_PREFIX,
  type Machine,
  type McpServersList,
  MODEL_WINDOW_PREFIX,
  type RateLimitStatus,
} from "@aftermath/contracts";
import { LEFT_LOW_BELOW, planName, windowLabel, windowView } from "@/usage/plan-math";
import { chipAccounts, selectedAccountOf } from "@/usage/selected-account";

/*
 * The status bar's words and counts. Every number is
 * read from a source the app already has; nothing here is stored.
 */

const KIND_NAME: Readonly<Record<AccountKind, string>> = { claude: "Claude", codex: "Codex", antigravity: "Antigravity", muse: "Muse" };

/** The usage chip's tooltip: the chip reads the first agent's 5-hour window. */
export const usageHint = (kind: AccountKind): string => `${KIND_NAME[kind]} usage left in this 5-hour window`;
export const USAGE_HINT = usageHint("claude");
/** The chip's tooltip with no account yet: it still opens the popover and Usage. */
export const USAGE_EMPTY_HINT = "Usage";
export const REFRESH_HINT = "Refresh";
export const KEEP_AWAKE_HINT = "Keep this Mac awake while agents run";
export const SHORTCUTS_HINT = "Keyboard shortcuts ⌘/";

/** Stands for a share with no reading. */
export const NO_READING = "—";

/** A window's share left, `13%`; `—` before any reading (or once its reset has passed). */
export const leftPercent = (left: number | null | undefined): string => (left === null || left === undefined ? NO_READING : `${left}%`);
/** The same with its word, `13% left`; still `—` when not known. */
export const leftText = (left: number | null | undefined): string => (left === null || left === undefined ? NO_READING : `${left}% left`);

/** Settings › Sandbox's path warnings (`sandboxPathIssues`): the entries that carry an issue. */
export const sandboxWarnings = (issues: ReadonlyArray<string | null> | undefined): number =>
  issues === undefined ? 0 : issues.filter((i) => i !== null).length;

export const sandboxHint = (n: number): string => `Sandbox: ${n} warning${n === 1 ? "" : "s"}`;

/** The keep-awake tooltip: the Power setting's mode, then what the Mac is doing now when known. */
export const keepAwakeHint = (modeLabel: string | undefined, keepingAwake: boolean | undefined): string =>
  [KEEP_AWAKE_HINT, modeLabel, keepingAwake === undefined ? undefined : keepingAwake ? "Awake now" : "Not now"]
    .filter((s): s is string => s !== undefined)
    .join(" · ");

/**
 * MCP servers a chat last saw connected, over every project's list (Settings › MCP servers): one
 * per name, since the same server (a user-wide one) shows in every project.
 */
export const connectedMcpServers = (lists: ReadonlyArray<McpServersList>): number => {
  const names = new Set<string>();
  for (const l of lists) for (const s of [...l.configured, ...l.managed]) if (s.status === "connected") names.add(s.name);
  return names.size;
};

/** Machines with a turn or a card run going (`working`); `waiting` is the bell's, not busy. */
export const busyMachines = (machines: ReadonlyArray<Pick<Machine, "state">>): number =>
  machines.filter((m) => m.state === "working").length;

export const terminalsHint = (n: number): string => `Terminal sessions: ${n}`;
export const mcpHint = (n: number): string => `MCP servers connected: ${n}`;
export const machinesHint = (n: number): string => `Machines busy: ${n}`;

/** The agents the usage popover lists, in this order (Claude's first). */
const USAGE_KINDS: ReadonlyArray<AccountKind> = ["claude", "codex", "antigravity", "muse"];

const windowOf = (limits: ReadonlyArray<RateLimitStatus>, accountId: string, window: string): RateLimitStatus | undefined =>
  limits.find((l) => l.accountId === accountId && l.window === window);

/** One agent in the usage chip: its logo and its selected account's 5-hour share left (`13%`, `—`). */
export interface UsageChipItem {
  readonly kind: AccountKind;
  readonly accountId: string;
  readonly percent: string;
}

/**
 * The usage chip (StatusBarSlack), signed-in accounts only: the selected Claude account's 5-hour share (else the first
 * agent's that has an account), then each other agent's selected account that has a 5-hour
 * reading. Empty without any account.
 */
export const usageChipItems = (
  accounts: ReadonlyArray<Account> | null,
  limits: ReadonlyArray<RateLimitStatus>,
  now: number,
): UsageChipItem[] => {
  const { primary, others } = chipAccounts((accounts ?? []).filter(accountSignedIn));
  if (primary === undefined) return [];
  const item = (a: Account): { item: UsageChipItem; known: boolean } => {
    const five = windowOf(limits, a.id, "five_hour");
    const left = five === undefined ? null : windowView(five, now).left;
    return { item: { kind: a.kind, accountId: a.id, percent: leftPercent(left) }, known: left !== null };
  };
  return [item(primary).item, ...others.map(item).filter((o) => o.known).map((o) => o.item)];
};

/** One window's meter in the usage popover. */
export interface UsageMeter {
  readonly window: string;
  readonly label: string;
  /** `resets in 1 h 12 m`, `resets Mon 09:00`; null without a reset time. */
  readonly reset: string | null;
  /** The share left, 0 to 100; null when not known (or its reset has passed). */
  readonly left: number | null;
  /** Nearly gone: under `LEFT_LOW_BELOW` left, drawn in the warning colour. */
  readonly low: boolean;
}

/** One account in the usage popover: who it is and its 5-hour and weekly meters (none before a reading). */
export interface UsageAccount {
  readonly accountId: string;
  readonly kind: AccountKind;
  readonly name: string;
  /** `Claude · Max · in use`. */
  readonly detail: string;
  readonly meters: ReadonlyArray<UsageMeter>;
}

const METER_WINDOWS = [
  { window: "five_hour", label: "5-hour window" },
  { window: "seven_day", label: "This week" },
] as const;

/**
 * An account's meters. Antigravity has a separate allowance per model group: Gemini's is the
 * account's own 5-hour and weekly pair, and every other group's windows follow under their names.
 */
const metersOf = (
  kind: AccountKind,
  limits: ReadonlyArray<RateLimitStatus>,
  accountId: string,
): ReadonlyArray<{ readonly label: string; readonly limit: RateLimitStatus }> => {
  const groups =
    kind !== "antigravity"
      ? []
      : limits
          .filter((l) => l.accountId === accountId && (l.window.startsWith(FIVE_HOUR_MODEL_WINDOW_PREFIX) || l.window.startsWith(MODEL_WINDOW_PREFIX)))
          .map((limit) => ({ label: windowLabel(limit.window), limit }))
          .sort((a, b) => a.label.localeCompare(b.label));
  const own = METER_WINDOWS.flatMap(({ window, label }) => {
    const limit = windowOf(limits, accountId, window);
    return limit === undefined ? [] : [{ label: groups.length === 0 ? label : `${windowLabel(window)} · Gemini`, limit }];
  });
  return [...own, ...groups];
};

/**
 * The usage popover's accounts (StatusBarSlack `.sb-used-pop`): every signed-in Claude, Codex,
 * Antigravity and Muse account (`accountSignedIn`), with or without a reading (an
 * account without one has no meters), the agents in that order, each agent's selected account
 * ("in use") first when it is listed.
 */
export const usageAccounts = (
  accounts: ReadonlyArray<Account> | null,
  limits: ReadonlyArray<RateLimitStatus>,
  now: number,
): UsageAccount[] =>
  USAGE_KINDS.flatMap((kind) => {
    const selected = selectedAccountOf(accounts, kind);
    const ofKind = (accounts ?? []).filter((a) => a.kind === kind && accountSignedIn(a));
    const ordered =
      selected === undefined || !ofKind.includes(selected) ? ofKind : [selected, ...ofKind.filter((a) => a.id !== selected.id)];
    return ordered.flatMap((a) => {
      const meters = metersOf(kind, limits, a.id).map(({ label, limit }) => {
        const view = windowView(limit, now);
        return { window: limit.window, label, reset: view.reset, left: view.left, low: view.left !== null && view.left < LEFT_LOW_BELOW };
      });
      const detail = [KIND_NAME[kind], planName(a.identity?.plan), a.id === selected?.id ? "in use" : null]
        .filter((s): s is string => s !== null)
        .join(" · ");
      return [{ accountId: a.id, kind, name: accountLabel(a), detail, meters }];
    });
  });

/** The newest reading the popover shows, for its "Updated … ago"; null without one. */
export const usageUpdatedAt = (limits: ReadonlyArray<RateLimitStatus>, shown: ReadonlyArray<UsageAccount>): string | null => {
  const read = new Set(shown.flatMap((a) => a.meters.map((m) => `${a.accountId} ${m.window}`)));
  let newest: string | null = null;
  for (const l of limits) {
    if (!read.has(`${l.accountId} ${l.window}`)) continue;
    if (newest === null || Date.parse(l.observedAt) > Date.parse(newest)) newest = l.observedAt;
  }
  return newest;
};
