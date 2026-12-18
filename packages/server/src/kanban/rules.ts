import {
  BOARD_RULE_CHAIN_DEPTH_MAX,
  BOARD_RULES_KEY_PREFIX,
  type Board,
  type BoardCard,
  type BoardColumn,
  type BoardColumnDef,
  BoardRule,
  type BoardRuleAction,
  type BoardRuleCondition,
  BoardRuleInvalid,
  type BoardRules,
  type BoardRuleTrigger,
  boardRulesInvalid,
  type CardPriority,
  type CardType,
  DEFAULT_CARD_PRIORITY,
  needsYouKey,
  nextRuns,
  parseCron,
  type RiskLevel,
  resolveCardColumn,
} from "@aftermath/contracts";
import { Effect, Option, Schema } from "effect";
import * as Projects from "../db/projects.js";
import * as Settings from "../db/settings.js";
import { projectKey } from "./e2e-config.js";

/*
 * P7f automation rules, server side: the store (`board.rules.<projectId>`) and the evaluator. Pure
 * apart from the store: `rules-watch.ts` feeds it the boards and the ended runs and carries out
 * what it decides.
 *
 * - `RulesTracker` turns a project's boards into events by comparing each board with the last
 *   one it saw (as the needs-you notices do): a card entering or leaving a column (a new card
 *   enters its column), its type set, its merge. Ended runs (agent, review, test) come from the
 *   runs table past a watermark; needs-you durations and schedules are checked on each pass. A
 *   project's first look is silent: an app start never replays what already happened.
 * - `planFirings` matches the events against the enabled rules (trigger, then conditions).
 * - `ChainGuard` is the loop guard: a rule's action on a card marks that card's next events as
 *   the same chain (for `CHAIN_TTL_MS`), which carries the rules that already fired and its depth.
 *   A rule never fires twice in one chain for the same card, and a chain takes at most
 *   `BOARD_RULE_CHAIN_DEPTH_MAX` steps.
 */

// ---------------------------------------------------------------------------------------------
// Store

export const boardRulesKey = (projectId: string) => projectKey(BOARD_RULES_KEY_PREFIX, projectId);

const decodeRules = Schema.decodeUnknownOption(Schema.Array(BoardRule));

/** A stored value as rules, or null when it is unreadable. */
export const parseBoardRules = (raw: string): ReadonlyArray<BoardRule> | null => {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  const decoded = decodeRules(json);
  return Option.isNone(decoded) ? null : decoded.value;
};

/** Trimmed names and new-card titles. */
export const cleanRules = (rules: ReadonlyArray<BoardRule>): ReadonlyArray<BoardRule> =>
  rules.map((r) => ({
    ...r,
    name: r.name.trim(),
    actions: r.actions.map((a) => (a.kind === "add-card" ? { ...a, title: a.title.trim() } : a)),
  }));

/** One board's rules (none stored, or unreadable: none). Needs the SQL client. */
export const readBoardRules = (projectId: string) =>
  Effect.map(Settings.get(boardRulesKey(projectId)), (raw) => (Option.isNone(raw) ? [] : (parseBoardRules(raw.value) ?? [])));

/** Every board's stored rules, by project id (unreadable values and deleted projects left out). */
export const readAllBoardRules = Effect.gen(function* () {
  const out = new Map<string, ReadonlyArray<BoardRule>>();
  const prefix = `${BOARD_RULES_KEY_PREFIX}.`;
  const stored = yield* Settings.listPrefix(prefix);
  if (stored.length === 0) return out;
  const projects = new Set((yield* Projects.list()).map((p) => p.id));
  for (const [key, raw] of stored) {
    const projectId = key.slice(prefix.length);
    if (!projects.has(projectId)) continue;
    const rules = parseBoardRules(raw);
    if (rules !== null && rules.length > 0) out.set(projectId, rules);
  }
  return out;
});

/**
 * Replaces the board's rules: an empty list deletes the row. Fails `BoardRuleInvalid` and writes
 * nothing when `boardRulesInvalid` refuses them against the board's `columns`.
 */
export const writeBoardRules = (projectId: string, given: ReadonlyArray<BoardRule>, columns: ReadonlyArray<BoardColumnDef>) =>
  Effect.gen(function* () {
    const rules = cleanRules(given);
    const invalid = boardRulesInvalid(rules, columns);
    if (invalid !== null) return yield* Effect.fail(new BoardRuleInvalid(invalid));
    if (rules.length === 0) yield* Settings.remove(boardRulesKey(projectId));
    else yield* Settings.set(boardRulesKey(projectId), JSON.stringify(rules));
    return { projectId, rules } satisfies BoardRules;
  });

// ---------------------------------------------------------------------------------------------
// Events

/** What the rules read of a card. */
export interface RuleCard {
  readonly id: string;
  readonly title: string;
  readonly stage: BoardColumn;
  /** The board column it sits in (`resolveCardColumn`; the stage's id when none resolves). */
  readonly columnId: string;
  readonly type: CardType | null;
  readonly priority: CardPriority;
  readonly risk: RiskLevel | null;
  /** `needsYouKey`: what it needs the owner for, or null. */
  readonly needs: string | null;
  readonly merged: boolean;
  /** Archived (Backlog, cancelled): rules leave it alone. */
  readonly archived: boolean;
}

export const ruleCardOf = (card: BoardCard, columns: ReadonlyArray<BoardColumnDef>, autoRounds: number | undefined): RuleCard => ({
  id: card.id,
  title: card.title,
  stage: card.column,
  columnId: resolveCardColumn(columns, card.column, card.columnId ?? null)?.id ?? card.column,
  type: card.type ?? null,
  priority: card.priority ?? DEFAULT_CARD_PRIORITY,
  risk: card.risk?.level ?? null,
  needs: needsYouKey(card, autoRounds),
  merged: card.merge?.state === "merged",
  archived: card.column === "backlog" && card.badge === "cancelled",
});

/** A board's cards as the rules read them (goals left out: their column follows their cards). */
export const ruleCardsOf = (board: Board, columns: ReadonlyArray<BoardColumnDef>): ReadonlyArray<RuleCard> =>
  board.cards.filter((c) => c.kind !== "goal").map((c) => ruleCardOf(c, columns, board.autoRounds));

export type RuleEvent =
  | { readonly kind: "enters-column"; readonly cardId: string; readonly columnId: string }
  | { readonly kind: "leaves-column"; readonly cardId: string; readonly columnId: string }
  | { readonly kind: "agent-finished"; readonly cardId: string }
  | { readonly kind: "review-result"; readonly cardId: string; readonly verdict: "approve" | "changes" }
  | { readonly kind: "tests"; readonly cardId: string; readonly result: "pass" | "fail" }
  | { readonly kind: "merged"; readonly cardId: string }
  | { readonly kind: "label-added"; readonly cardId: string; readonly label: CardType }
  /** Already past `ruleId`'s duration: for that rule only. */
  | { readonly kind: "needs-you"; readonly cardId: string; readonly ruleId: string }
  /** `ruleId`'s schedule came due: for that rule only. */
  | { readonly kind: "schedule"; readonly ruleId: string }
  | { readonly kind: "main-red"; readonly cardId: string };

/** A run that ended, as `rules-watch.ts` reads it from the runs table. */
export interface EndedRun {
  readonly id: string;
  readonly cardId: string;
  readonly kind: string;
  readonly state: string;
  readonly endedAt: string;
  /** A review's `review_report` verdict, else null. */
  readonly verdict: string | null;
  /** A test run's `test_report` failed count, else null (no report: the suite never ran). */
  readonly testsFailed?: number | null;
}

const AGENT_RUN_KINDS: ReadonlySet<string> = new Set(["first", "continue", "resume", "reply", "fix"]);

/**
 * The event an ended run is, or null (a stopped run, a setup run, a review with no verdict, a test
 * run that failed without a failing test: its set-up or the app, not the tests).
 */
export const runEventOf = (run: EndedRun): RuleEvent | null => {
  if (AGENT_RUN_KINDS.has(run.kind)) return run.state === "completed" ? { kind: "agent-finished", cardId: run.cardId } : null;
  if (run.kind === "review" && run.state === "completed" && (run.verdict === "approve" || run.verdict === "changes")) {
    return { kind: "review-result", cardId: run.cardId, verdict: run.verdict };
  }
  if (run.kind === "test" && run.state === "completed") return { kind: "tests", cardId: run.cardId, result: "pass" };
  if (run.kind === "test" && run.state === "failed" && (run.testsFailed ?? 0) > 0) return { kind: "tests", cardId: run.cardId, result: "fail" };
  return null;
};

interface NeedsEpisode {
  readonly key: string;
  readonly sinceMs: number;
  /** The needs-you rules that already fired in this episode. */
  readonly fired: Set<string>;
}

interface ProjectState {
  cards: Map<string, RuleCard>;
  readonly needs: Map<string, NeedsEpisode>;
  /**
   * The newest end read (ISO). Reads start `RUNS_LOOKBACK_MS` before it (a run whose end is written
   * a little after a later one's still counts); `seen`: the runs read in that window, by end.
   */
  runsSince: string;
  readonly seen: Map<string, string>;
  /** The first look (ISO): runs that ended before it are the past, never events. */
  readonly lookedFrom: string;
  /** Each schedule rule's last check (ms). */
  readonly scheduleChecked: Map<string, number>;
}

/** How far before the newest end read the next read starts (ends written out of order). */
export const RUNS_LOOKBACK_MS = 10_000;

/** The longest a pass reads of a project's ended runs. */
export const ENDED_RUNS_PER_PASS = 200;

export class RulesTracker {
  private readonly projects = new Map<string, ProjectState>();

  private stateOf(projectId: string, nowMs: number): { readonly state: ProjectState; readonly first: boolean } {
    const known = this.projects.get(projectId);
    if (known !== undefined) return { state: known, first: false };
    const state: ProjectState = {
      cards: new Map(),
      needs: new Map(),
      runsSince: new Date(nowMs).toISOString(),
      seen: new Map(),
      lookedFrom: new Date(nowMs).toISOString(),
      scheduleChecked: new Map(),
    };
    this.projects.set(projectId, state);
    return { state, first: true };
  }

  /** The board's changes since the last look, as events (the first look: none). */
  observe(projectId: string, cards: ReadonlyArray<RuleCard>, nowMs: number): ReadonlyArray<RuleEvent> {
    const { state, first } = this.stateOf(projectId, nowMs);
    const before = state.cards;
    const out: RuleEvent[] = [];
    const next = new Map<string, RuleCard>();
    for (const card of cards) {
      next.set(card.id, card);
      const was = before.get(card.id);
      // A needs-you episode runs from the first look that sees it until the card no longer needs you.
      const episode = state.needs.get(card.id);
      if (card.needs === null) state.needs.delete(card.id);
      else if (episode === undefined || episode.key !== card.needs) state.needs.set(card.id, { key: card.needs, sinceMs: nowMs, fired: new Set() });
      if (first) continue;
      if (was === undefined) {
        out.push({ kind: "enters-column", cardId: card.id, columnId: card.columnId });
        if (card.type !== null) out.push({ kind: "label-added", cardId: card.id, label: card.type });
        continue;
      }
      if (was.columnId !== card.columnId) {
        out.push({ kind: "leaves-column", cardId: card.id, columnId: was.columnId });
        out.push({ kind: "enters-column", cardId: card.id, columnId: card.columnId });
      }
      if (card.type !== null && card.type !== was.type) out.push({ kind: "label-added", cardId: card.id, label: card.type });
      if (card.merged && !was.merged) out.push({ kind: "merged", cardId: card.id });
    }
    for (const id of state.needs.keys()) if (!next.has(id)) state.needs.delete(id);
    state.cards = next;
    return out;
  }

  /** Where the next read of the project's ended runs starts (ISO); the first call starts now. */
  runsSince(projectId: string, nowMs: number): string {
    const since = this.stateOf(projectId, nowMs).state.runsSince;
    return new Date(Date.parse(since) - RUNS_LOOKBACK_MS).toISOString();
  }

  /** The events of runs read since `runsSince` (each run once), and the watermark moved past them. */
  runEvents(projectId: string, runs: ReadonlyArray<EndedRun>, nowMs: number): ReadonlyArray<RuleEvent> {
    const { state } = this.stateOf(projectId, nowMs);
    const floor = new Date(Date.parse(state.runsSince) - RUNS_LOOKBACK_MS).toISOString();
    const out: RuleEvent[] = [];
    for (const run of runs) {
      // Older than the window, or already read: never an event twice.
      if (run.endedAt < floor || run.endedAt < state.lookedFrom || state.seen.has(run.id)) continue;
      state.seen.set(run.id, run.endedAt);
      if (run.endedAt > state.runsSince) state.runsSince = run.endedAt;
      const event = runEventOf(run);
      if (event !== null) out.push(event);
    }
    const kept = new Date(Date.parse(state.runsSince) - RUNS_LOOKBACK_MS).toISOString();
    for (const [id, endedAt] of state.seen) if (endedAt < kept) state.seen.delete(id);
    return out;
  }

  /** Needs-you rules whose duration a card's episode has now passed (each once per episode). */
  needsYouDue(projectId: string, rules: ReadonlyArray<BoardRule>, nowMs: number): ReadonlyArray<RuleEvent> {
    const state = this.projects.get(projectId);
    if (state === undefined) return [];
    const out: RuleEvent[] = [];
    for (const rule of rules) {
      const t = rule.trigger;
      if (!rule.enabled || t.kind !== "needs-you") continue;
      for (const [cardId, episode] of state.needs) {
        if (episode.fired.has(rule.id) || nowMs - episode.sinceMs < t.minutes * 60_000) continue;
        episode.fired.add(rule.id);
        out.push({ kind: "needs-you", cardId, ruleId: rule.id });
      }
    }
    return out;
  }

  /** Schedule rules that came due since their last check (a rule's first check only starts its clock). */
  scheduleDue(projectId: string, rules: ReadonlyArray<BoardRule>, nowMs: number): ReadonlyArray<RuleEvent> {
    const { state } = this.stateOf(projectId, nowMs);
    const out: RuleEvent[] = [];
    const live = new Set<string>();
    for (const rule of rules) {
      const t = rule.trigger;
      if (!rule.enabled || t.kind !== "schedule") continue;
      live.add(rule.id);
      const last = state.scheduleChecked.get(rule.id);
      state.scheduleChecked.set(rule.id, nowMs);
      if (last === undefined) continue;
      const parsed = parseCron(t.cron);
      if (!parsed.ok) continue;
      if (nextRuns(parsed.spec, t.timeZone, last, 1, nowMs).length > 0) out.push({ kind: "schedule", ruleId: rule.id });
    }
    for (const id of state.scheduleChecked.keys()) if (!live.has(id)) state.scheduleChecked.delete(id);
    return out;
  }

  /** The cards the last look saw. */
  cardsOf(projectId: string): ReadonlyMap<string, RuleCard> {
    return this.projects.get(projectId)?.cards ?? new Map();
  }

  /** Whether the project has had its first look (and is not forgotten since). */
  knows(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  /** Forgets a project: its next look is silent again. */
  forget(projectId: string): void {
    this.projects.delete(projectId);
  }

  forgetExcept(keep: ReadonlySet<string>): void {
    for (const id of this.projects.keys()) if (!keep.has(id)) this.projects.delete(id);
  }

  size(): { readonly projects: number; readonly cards: number } {
    let cards = 0;
    for (const p of this.projects.values()) cards += p.cards.size;
    return { projects: this.projects.size, cards };
  }
}

// ---------------------------------------------------------------------------------------------
// Matching

/** Whether `event` is what `trigger` waits for (needs-you and schedule events name their rule). */
export const triggerMatches = (rule: Pick<BoardRule, "id" | "trigger">, event: RuleEvent): boolean => {
  const t: BoardRuleTrigger = rule.trigger;
  switch (event.kind) {
    case "enters-column":
    case "leaves-column":
      return t.kind === event.kind && t.columnId === event.columnId;
    case "agent-finished":
    case "merged":
    case "main-red":
      return t.kind === event.kind;
    case "review-result":
      return t.kind === "review-result" && t.verdict === event.verdict;
    case "tests":
      return t.kind === "tests" && (t.result === undefined || t.result === event.result);
    case "label-added":
      return t.kind === "label-added" && t.label === event.label;
    case "needs-you":
    case "schedule":
      return t.kind === event.kind && rule.id === event.ruleId;
  }
};

/** Whether every condition holds for the card (no conditions: true; a condition with no card: false). */
export const conditionsHold = (conditions: ReadonlyArray<BoardRuleCondition> | undefined, card: RuleCard | undefined): boolean =>
  (conditions ?? []).every((c) => {
    if (card === undefined) return false;
    switch (c.kind) {
      case "label":
        return card.type === c.label;
      case "priority":
        return card.priority === c.priority;
      case "risk":
        return card.risk === c.level;
      case "column":
        return card.columnId === c.columnId;
      case "lines-changed":
        // Refused at validation; a stored one (from a newer build) never holds.
        return false;
    }
  });

// ---------------------------------------------------------------------------------------------
// Loop guard

/** A chain of rule actions: how many steps it took, and the rules that fired in it. */
export interface Chain {
  readonly depth: number;
  readonly fired: ReadonlySet<string>;
}

export const ROOT_CHAIN: Chain = { depth: 0, fired: new Set() };

/** How long a card's next events count as the chain a rule's action began. */
export const CHAIN_TTL_MS = 15_000;

/**
 * Loops through real runs (agent finished → move to Review; changes asked → move to In progress)
 * outlive a chain: a rule fires at most this many times per card in `RULE_RATE_WINDOW_MS`.
 */
export const RULE_RATE_MAX = 5;
export const RULE_RATE_WINDOW_MS = 60 * 60_000;

export class ChainGuard {
  private readonly pending = new Map<string, { readonly chain: Chain; readonly untilMs: number }>();
  /** `ruleId|cardId` → when it fired, within the rate window. */
  private readonly fired = new Map<string, number[]>();

  /** Whether `ruleId` may fire on the card now (under `RULE_RATE_MAX` in the window). */
  underRate(ruleId: string, cardId: string, nowMs: number): boolean {
    const times = (this.fired.get(`${ruleId}|${cardId}`) ?? []).filter((t) => nowMs - t < RULE_RATE_WINDOW_MS);
    return times.length < RULE_RATE_MAX;
  }

  /** Counts a firing of `ruleId` on the card. */
  count(ruleId: string, cardId: string, nowMs: number): void {
    const key = `${ruleId}|${cardId}`;
    const times = (this.fired.get(key) ?? []).filter((t) => nowMs - t < RULE_RATE_WINDOW_MS);
    times.push(nowMs);
    this.fired.set(key, times);
  }

  /** The chain the card's events now belong to (its pending one, taken), else a new chain. */
  take(cardId: string, nowMs: number): Chain {
    const held = this.pending.get(cardId);
    this.pending.delete(cardId);
    return held !== undefined && held.untilMs >= nowMs ? held.chain : ROOT_CHAIN;
  }

  /** `ruleId`, fired in `chain`, acted on the card: its next events are the chain's next step. */
  extend(cardId: string, chain: Chain, ruleId: string, nowMs: number): void {
    const held = this.pending.get(cardId);
    const fired = new Set([...chain.fired, ruleId, ...(held !== undefined && held.untilMs >= nowMs ? held.chain.fired : [])]);
    const depth = Math.max(chain.depth + 1, held !== undefined && held.untilMs >= nowMs ? held.chain.depth : 0);
    this.pending.set(cardId, { chain: { depth, fired }, untilMs: nowMs + CHAIN_TTL_MS });
  }

  /** Drops chains past their time, and firings past the rate window. */
  prune(nowMs: number): void {
    for (const [id, held] of this.pending) if (held.untilMs < nowMs) this.pending.delete(id);
    for (const [key, times] of this.fired) {
      const kept = times.filter((t) => nowMs - t < RULE_RATE_WINDOW_MS);
      if (kept.length === 0) this.fired.delete(key);
      else this.fired.set(key, kept);
    }
  }

  size(): number {
    return this.pending.size;
  }
}

/** A rule to carry out: on `cardId` (null: a scheduled rule with no card), in `chain`. */
export interface Firing {
  readonly rule: BoardRule;
  readonly cardId: string | null;
  readonly chain: Chain;
}

/** A rule that matched but was held back: `loop` (it already fired in the chain), `depth` or `rate` (`RULE_RATE_MAX`). */
export interface HeldFiring {
  readonly ruleId: string;
  readonly cardId: string;
  readonly why: "loop" | "depth" | "rate";
}

/** The most cards one scheduled rule acts on per run. */
export const SCHEDULE_CARDS_MAX = 20;

const eventCardId = (event: RuleEvent): string | null => (event.kind === "schedule" ? null : event.cardId);

/**
 * The firings `events` call for under `rules` (enabled ones only), in event then rule order, with
 * the matches the loop guard held back. Each card's chain is taken once per call, so every event
 * of the card in this pass belongs to it.
 */
export const planFirings = (p: {
  readonly rules: ReadonlyArray<BoardRule>;
  readonly events: ReadonlyArray<RuleEvent>;
  readonly cards: ReadonlyMap<string, RuleCard>;
  readonly guard: ChainGuard;
  readonly nowMs: number;
}): { readonly firings: ReadonlyArray<Firing>; readonly held: ReadonlyArray<HeldFiring> } => {
  const firings: Firing[] = [];
  const held: HeldFiring[] = [];
  const chains = new Map<string, Chain>();
  const chainOf = (cardId: string) => {
    let chain = chains.get(cardId);
    if (chain === undefined) {
      chain = p.guard.take(cardId, p.nowMs);
      chains.set(cardId, chain);
    }
    return chain;
  };
  const once = new Set<string>();
  const fire = (rule: BoardRule, cardId: string) => {
    const key = `${rule.id}|${cardId}`;
    if (once.has(key)) return;
    once.add(key);
    const chain = chainOf(cardId);
    if (chain.fired.has(rule.id)) held.push({ ruleId: rule.id, cardId, why: "loop" });
    else if (chain.depth >= BOARD_RULE_CHAIN_DEPTH_MAX) held.push({ ruleId: rule.id, cardId, why: "depth" });
    else if (!p.guard.underRate(rule.id, cardId, p.nowMs)) held.push({ ruleId: rule.id, cardId, why: "rate" });
    else {
      p.guard.count(rule.id, cardId, p.nowMs);
      firings.push({ rule, cardId, chain });
    }
  };
  const enabled = p.rules.filter((r) => r.enabled);
  for (const event of p.events) {
    const cardId = eventCardId(event);
    if (cardId === null) {
      const rule = enabled.find((r) => triggerMatches(r, event));
      if (rule === undefined) continue;
      if ((rule.conditions ?? []).length === 0) {
        firings.push({ rule, cardId: null, chain: ROOT_CHAIN });
        continue;
      }
      let n = 0;
      for (const card of p.cards.values()) {
        if (n >= SCHEDULE_CARDS_MAX) break;
        if (card.archived || !conditionsHold(rule.conditions, card)) continue;
        n += 1;
        fire(rule, card.id);
      }
      continue;
    }
    const card = p.cards.get(cardId);
    // A card the board no longer shows (deleted, a goal) or archived: nothing acts on it.
    if (card === undefined || card.archived) continue;
    for (const rule of enabled) {
      if (triggerMatches(rule, event) && conditionsHold(rule.conditions, card)) fire(rule, cardId);
    }
  }
  return { firings, held };
};

/** Whether the action changes the card it runs on (and so makes the chain's next step). */
export const actionTouchesCard = (action: BoardRuleAction): boolean =>
  action.kind === "move" || action.kind === "add-label" || action.kind === "run-column-action";
