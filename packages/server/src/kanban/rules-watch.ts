import {
  type Board,
  type BoardColumn,
  type BoardColumnDef,
  type BoardRule,
  type BoardRuleAction,
  type CardType,
  NOTIFY_BODY_MAX,
  NOTIFY_TITLE_MAX,
} from "@aftermath/contracts";
import { Cause, Duration, Effect, PubSub, type Scope, Semaphore, Stream } from "effect";
import {
  actionTouchesCard,
  ChainGuard,
  type EndedRun,
  ENDED_RUNS_PER_PASS,
  type Firing,
  planFirings,
  type RuleCard,
  ruleCardsOf,
  type RuleEvent,
  RulesTracker,
} from "./rules.js";

/*
 * P7f: runs the boards' automation rules. It hears the board engine's change signals (a project
 * id, or every project) and the nightly's "main is red" cards, and at most once per `throttleMs`
 * re-reads the boards that changed and have enabled rules: their cards (`RulesTracker.observe`),
 * the runs that ended since the last read, and due needs-you durations; a `tickMs` timer also
 * looks at the projects with needs-you or schedule rules (durations pass without any change).
 * What fires runs one action at a time through `RuleActions` (the owner's own engine and board
 * paths). A failed read skips that project until its next change; a failed action is logged by
 * kind and never stops the next. Logs carry ids and kinds, never a title, a name or a path.
 */

/** What a rule's actions do, through the engine's and the board service's own paths. */
export interface RuleActions {
  /** The owner's move into the board column (`columnId`, counting as `stage`). */
  readonly move: (cardId: string, stage: BoardColumn, columnId: string) => Effect.Effect<void, unknown>;
  readonly setLabel: (cardId: string, label: CardType, by: string) => Effect.Effect<void, unknown>;
  /** The owner's Resume in the card's column (Retry review, Run tests again). */
  readonly runColumnAction: (cardId: string) => Effect.Effect<void, unknown>;
  readonly notify: (to: "me" | "phone", text: { readonly title: string; readonly body: string }, projectId: string) => Effect.Effect<void, unknown>;
  /** A new card; its id. */
  readonly addCard: (p: {
    readonly projectId: string;
    readonly column: "backlog" | "todo";
    readonly title: string;
    readonly description?: string | undefined;
    readonly label?: CardType | undefined;
    readonly madeBy: string;
  }) => Effect.Effect<string, unknown>;
  /** A line on the card's activity. */
  readonly activity: (cardId: string, line: string) => Effect.Effect<void, unknown>;
}

export interface BoardRulesDeps {
  /** A subscription to board signals, taken before the first read. */
  readonly signals: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
  /** The marker a signal for every project carries. */
  readonly all: string;
  /** The "main is red" cards the nightly opens. */
  readonly mainRed: Effect.Effect<Stream.Stream<{ readonly projectId: string; readonly cardId: string }>, never, Scope.Scope>;
  /** Every board's stored rules, by project. */
  readonly rules: Effect.Effect<ReadonlyMap<string, ReadonlyArray<BoardRule>>, unknown>;
  readonly columns: (projectId: string) => ReadonlyArray<BoardColumnDef>;
  readonly snapshot: (projectId: string) => Effect.Effect<Board, unknown>;
  /** The project's name, for a notification's body. */
  readonly projectName: (projectId: string) => Effect.Effect<string | undefined>;
  /** The project's runs that ended at or after `since` (ISO), oldest first, at most `limit`. */
  readonly endedRuns: (projectId: string, since: string, limit: number) => Effect.Effect<ReadonlyArray<EndedRun>, unknown>;
  readonly act: RuleActions;
  readonly throttleMs: number;
  readonly tickMs: number;
  readonly now?: () => number;
  readonly log: (line: string) => Effect.Effect<void>;
}

/** The rules' re-read pace: a burst of moves is read once. */
export const BOARD_RULES_THROTTLE_MS = 1_000;
/** How often durations and schedules are looked at with no board change. */
export const BOARD_RULES_TICK_MS = 30_000;

const cut = (text: string, max: number): string => {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  return chars.length <= max ? chars.join("") : `${chars.slice(0, max - 1).join("")}…`;
};

/** The notification a rule's `notify` sends: the rule's name, and the card (or the board) it ran on. */
export const ruleNotifyText = (rule: Pick<BoardRule, "name">, card: Pick<RuleCard, "title"> | undefined, projectName: string | undefined) => ({
  title: cut(`Automation: ${rule.name}`, NOTIFY_TITLE_MAX),
  body: cut(card === undefined ? (projectName ?? "A scheduled rule ran") : projectName === undefined ? card.title : `${card.title} · ${projectName}`, NOTIFY_BODY_MAX),
});

/** "by automation “Name”": who the board says made a change. */
export const ruleBy = (rule: Pick<BoardRule, "name">): string => `by automation “${rule.name}”`;

/** The card's activity line for a rule's move or run. */
export const ruleActivityLine = (rule: Pick<BoardRule, "name">, action: BoardRuleAction, columns: ReadonlyArray<BoardColumnDef>): string | null => {
  if (action.kind === "move") {
    const def = columns.find((c) => c.id === action.columnId);
    return `Moved to ${def?.name ?? action.columnId} ${ruleBy(rule)}`;
  }
  if (action.kind === "run-column-action") return `Column step run again ${ruleBy(rule)}`;
  return null;
};

const hasTimedTrigger = (rules: ReadonlyArray<BoardRule>) =>
  rules.some((r) => r.enabled && (r.trigger.kind === "needs-you" || r.trigger.kind === "schedule"));

export interface BoardRulesWatch {
  readonly stats: () => { readonly projects: number; readonly cards: number; readonly chains: number };
  /**
   * The rules were just saved (`SetBoardRules`): a board with an enabled rule that the watch does
   * not know yet takes its first (silent) look now, so a move right after the save fires. A known
   * board keeps its last look. Never fails (a failed read is logged; the next change looks).
   */
  readonly baseline: (projectId: string, rules: ReadonlyArray<BoardRule>) => Effect.Effect<void>;
}

export const watchBoardRules = (deps: BoardRulesDeps): Effect.Effect<BoardRulesWatch, never, Scope.Scope> =>
  Effect.gen(function* () {
    const now = deps.now ?? Date.now;
    // A pass and a save's baseline never interleave (a pass's `forgetExcept` would drop a fresh look).
    const lock = yield* Semaphore.make(1);
    const tracker = new RulesTracker();
    const guard = new ChainGuard();
    let all = true;
    let tick = false;
    const dirty = new Set<string>();
    const mainRed = new Map<string, string[]>();
    const wake = yield* PubSub.sliding<void>(1);
    yield* Effect.addFinalizer(() => PubSub.shutdown(wake));
    const woken = yield* PubSub.subscribe(wake);
    const poke = PubSub.publish(wake, undefined);
    const signals = yield* deps.signals;
    yield* Effect.forkScoped(
      signals.pipe(
        Stream.runForEach((projectId) =>
          Effect.sync(() => {
            if (projectId === deps.all) all = true;
            else dirty.add(projectId);
          }).pipe(Effect.andThen(poke)),
        ),
      ),
    );
    const reds = yield* deps.mainRed;
    yield* Effect.forkScoped(
      reds.pipe(
        Stream.runForEach((e) =>
          Effect.sync(() => {
            mainRed.set(e.projectId, [...(mainRed.get(e.projectId) ?? []), e.cardId]);
            dirty.add(e.projectId);
          }).pipe(Effect.andThen(poke)),
        ),
      ),
    );

    const quiet = <A>(tag: string, effect: Effect.Effect<A, unknown>, fallback: A): Effect.Effect<A> =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : deps.log(`rules: ${tag} failed`).pipe(Effect.as(fallback)),
        ),
      ) as Effect.Effect<A>;

    /** Carries out one firing, action by action; each card it changes takes the chain's next step. */
    /** `notified`: the scheduled rules that already notified this pass (one notification per run, not per card). */
    const carryOut = (
      projectId: string,
      firing: Firing,
      cards: ReadonlyMap<string, RuleCard>,
      columns: ReadonlyArray<BoardColumnDef>,
      notified: Set<string>,
    ) =>
      Effect.gen(function* () {
        const { rule, cardId, chain } = firing;
        // Kept up to date by the rule's own moves and labels: a later action decides on the card as it now is.
        let card = cardId === null ? undefined : cards.get(cardId);
        const at = cardId === null ? "board" : `card ${cardId}`;
        yield* deps.log(`rules: rule ${rule.id} fired on ${at} (${rule.trigger.kind}, depth ${chain.depth})`);
        for (const action of rule.actions) {
          const tag = `rule ${rule.id} ${action.kind} on ${at}`;
          const step: Effect.Effect<string | null, unknown> = Effect.gen(function* () {
            switch (action.kind) {
              case "move": {
                if (card === undefined) return null;
                const def = columns.find((c) => c.id === action.columnId);
                if (def === undefined || card.columnId === def.id) return null;
                yield* deps.act.move(card.id, def.countsAs, def.id);
                card = { ...card, stage: def.countsAs, columnId: def.id };
                return card.id;
              }
              case "add-label":
                if (card === undefined || card.type === action.label) return null;
                yield* deps.act.setLabel(card.id, action.label, ruleBy(rule));
                card = { ...card, type: action.label };
                return card.id;
              case "run-column-action":
                if (card === undefined) return null;
                yield* deps.act.runColumnAction(card.id);
                return card.id;
              case "notify": {
                if (action.to === "person") return null;
                if (rule.trigger.kind === "schedule") {
                  if (notified.has(rule.id)) return null;
                  notified.add(rule.id);
                }
                const projectName = yield* deps.projectName(projectId);
                yield* deps.act.notify(action.to, ruleNotifyText(rule, card, projectName), projectId);
                return null;
              }
              case "add-card":
                return yield* deps.act.addCard({
                  projectId,
                  column: action.column,
                  title: action.title,
                  description: action.description,
                  label: action.label,
                  madeBy: `automation “${rule.name}”`,
                });
              case "ask-owner":
              case "update-from-main":
                // Refused at validation; a stored one (from a newer build) does nothing.
                return null;
            }
          });
          const touched = yield* step.pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause as Cause.Cause<never>)
                : deps.log(`rules: ${tag} skipped (${errorTag(cause)})`).pipe(Effect.as(null)),
            ),
          );
          if (touched === null) continue;
          guard.extend(touched, chain, rule.id, now());
          if (actionTouchesCard(action) && card !== undefined && touched === card.id) {
            const line = ruleActivityLine(rule, action, columns);
            if (line !== null) yield* quiet("activity", deps.act.activity(card.id, line), undefined);
          }
        }
      });

    const passProject = (projectId: string, rules: ReadonlyArray<BoardRule>, timed: boolean) =>
      Effect.gen(function* () {
        const board = yield* quiet("snapshot", Effect.map(deps.snapshot(projectId), (b): Board | null => b), null);
        if (board === null) return;
        const columns = deps.columns(projectId);
        const nowMs = now();
        const events: RuleEvent[] = [...tracker.observe(projectId, ruleCardsOf(board, columns), nowMs)];
        const since = tracker.runsSince(projectId, nowMs);
        const runs = yield* quiet("runs", deps.endedRuns(projectId, since, ENDED_RUNS_PER_PASS), [] as ReadonlyArray<EndedRun>);
        events.push(...tracker.runEvents(projectId, runs, nowMs));
        for (const cardId of mainRed.get(projectId) ?? []) events.push({ kind: "main-red", cardId });
        mainRed.delete(projectId);
        events.push(...tracker.needsYouDue(projectId, rules, nowMs));
        if (timed) events.push(...tracker.scheduleDue(projectId, rules, nowMs));
        if (events.length === 0) return;
        const cards = tracker.cardsOf(projectId);
        const plan = planFirings({ rules, events, cards, guard, nowMs });
        for (const h of plan.held) yield* deps.log(`rules: rule ${h.ruleId} held on card ${h.cardId} (${h.why})`);
        const notified = new Set<string>();
        for (const firing of plan.firings) yield* carryOut(projectId, firing, cards, columns, notified);
      });

    const passBody = Effect.gen(function* () {
      const stored = yield* quiet("rules", deps.rules, null as ReadonlyMap<string, ReadonlyArray<BoardRule>> | null);
      // A failed read keeps what changed for the next pass.
      if (stored === null) return;
      const active = new Map<string, ReadonlyArray<BoardRule>>();
      for (const [projectId, rules] of stored) if (rules.some((r) => r.enabled)) active.set(projectId, rules);
      // A board with no enabled rule is forgotten: its next look (rules turned on) is silent.
      tracker.forgetExcept(new Set(active.keys()));
      for (const id of mainRed.keys()) if (!active.has(id)) mainRed.delete(id);
      guard.prune(now());
      const timed = tick;
      tick = false;
      const projects = new Set<string>();
      for (const projectId of active.keys()) {
        if (all || dirty.has(projectId) || (timed && hasTimedTrigger(active.get(projectId) ?? []))) projects.add(projectId);
      }
      all = false;
      dirty.clear();
      for (const projectId of projects) yield* passProject(projectId, active.get(projectId) ?? [], timed);
    });
    // A defect in a pass (a stored time zone the runtime refuses, say) is logged by tag; the watch goes on.
    const pass = Semaphore.withPermit(lock, passBody).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.failCause(cause as Cause.Cause<never>) : deps.log(`rules: pass failed (${errorTag(cause)})`),
      ),
    );

    // The first pass takes every board with rules as it is (silently, the tracker's first look).
    yield* pass;
    yield* Effect.forkScoped(
      Effect.forever(
        PubSub.take(woken).pipe(
          Effect.andThen(Effect.sleep(Duration.millis(deps.throttleMs))),
          Effect.andThen(PubSub.takeUpTo(woken, 1)),
          Effect.andThen(pass),
        ),
      ),
    );
    yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(Duration.millis(deps.tickMs)).pipe(
          Effect.andThen(Effect.sync(() => {
            tick = true;
          })),
          Effect.andThen(poke),
        ),
      ),
    );
    const baseline = (projectId: string, rules: ReadonlyArray<BoardRule>): Effect.Effect<void> =>
      Semaphore.withPermit(
        lock,
        Effect.gen(function* () {
          if (!rules.some((r) => r.enabled) || tracker.knows(projectId)) return;
          const board = yield* quiet("snapshot", Effect.map(deps.snapshot(projectId), (b): Board | null => b), null);
          if (board === null) return;
          // The first look: silent, and where the board's later changes are read from.
          tracker.observe(projectId, ruleCardsOf(board, deps.columns(projectId)), now());
        }),
      );
    return { stats: () => ({ ...tracker.size(), chains: guard.size() }), baseline };
  });

/** A failure's tag for the log (`CardBusy`, …), never its message. */
const errorTag = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some") {
    const e = failure.value as { readonly _tag?: unknown } | null;
    if (e !== null && typeof e === "object" && typeof e._tag === "string") return e._tag;
    return "error";
  }
  return "defect";
};

