import { CARD_TITLE_MAX } from "@aftermath/contracts";
import { type KeyboardEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { HUE_TEXT } from "@/components/ui/hue";
import { Icon } from "@/components/ui/icon";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Meter } from "@/components/ui/progress";
import { StatusDot } from "@/components/ui/status";
import { createCard, useBoardCard, useBoardSelect, useGoalIds } from "@/data/board";
import { cn } from "@/lib/utils";
import { useBoardActions } from "./board-context";
import { setGoalFilter, toggleGoalFilter, useGoalFilter, useNewGoalRequest } from "./board-ui-store";
import {
  doneGoalsText,
  goalHue,
  goalNeedsYou,
  goalProgressOf,
  goalProgressText,
  goalProgressValueText,
  splitGoals,
} from "./goal-view";

/*
 * Goals 2 (2026-12-11): the goals strip under the board's toolbar. One compact chip per active
 * goal: its title, a meter with "3/5" and a dot when one of its cards needs the owner. A chip's
 * click filters the board to that goal's cards; a second click clears it. Done goals fold into
 * "Done goals (N)". The toolbar's "New goal" opens a title input at the strip's end. Nothing at all
 * while the board has no goal and the input is closed.
 */

const COPY = {
  strip: "Goals",
  newGoal: "New goal",
  titlePlaceholder: "Goal title",
  open: "Open goal",
  needsYou: (n: number) => `${n} card${n === 1 ? "" : "s"} of this goal need${n === 1 ? "s" : ""} you`,
  filterOn: (title: string) => `Show only the cards of “${title}”`,
} as const;

/** The chip's parts, shared by the strip's chips and the done list's rows. */
function GoalProgress({ projectId, goalId }: { projectId: string; goalId: string }) {
  const goal = useBoardCard(projectId, goalId);
  if (goal === undefined) return null;
  const progress = goalProgressOf(goal);
  const needsYou = goalNeedsYou(goal);
  return (
    <>
      <Meter
        value={progress.done}
        max={Math.max(progress.total, 1)}
        tone={progress.total > 0 && progress.done === progress.total ? "success" : "info"}
        aria-label={`Progress of ${goal.title}`}
        valueText={goalProgressValueText(progress)}
        className="w-10 shrink-0"
      />
      <span data-testid="goal-chip-progress" className="shrink-0 text-ui-xs text-text-muted tabular-nums">
        {goalProgressText(progress)}
      </span>
      {needsYou > 0 ? (
        <StatusDot data-testid="goal-chip-needs-you" data-count={needsYou} tone="warning" label={COPY.needsYou(needsYou)} />
      ) : null}
    </>
  );
}

const GoalChip = memo(function GoalChip({ projectId, goalId, active }: { projectId: string; goalId: string; active: boolean }) {
  const goal = useBoardCard(projectId, goalId);
  const actions = useBoardActions();
  if (goal === undefined) return null;
  return (
    <span
      data-testid="goal-chip"
      data-goal-id={goalId}
      data-active={active ? "true" : undefined}
      className={cn(
        "flex h-7 max-w-64 min-w-0 items-center rounded-full border border-sidebar-line bg-surface text-ui-sm",
        active && "border-text-muted bg-surface-2",
      )}
    >
      <button
        type="button"
        data-testid="goal-chip-filter"
        aria-pressed={active}
        title={COPY.filterOn(goal.title)}
        onClick={() => toggleGoalFilter(projectId, goalId)}
        className="flex h-full min-w-0 items-center gap-2 rounded-full pr-2 pl-2.5 outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="goal" size="sm" weight={active ? "fill" : "regular"} data-hue={goalHue(goalId)} className={cn("shrink-0", HUE_TEXT[goalHue(goalId)])} aria-hidden="true" />
        <span data-testid="goal-chip-title" className="min-w-0 truncate text-text">
          {goal.title}
        </span>
        <GoalProgress projectId={projectId} goalId={goalId} />
      </button>
      {active ? (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="goal-chip-open"
          aria-label={`${COPY.open}: ${goal.title}`}
          title={COPY.open}
          onClick={() => actions.openDrawer(goalId)}
          className="mr-0.5 rounded-full"
        >
          <Icon name="chevronRight" size="sm" aria-hidden="true" />
        </Button>
      ) : null}
    </span>
  );
});

/** "Done goals (N)": the done goals in a popover, each opening its drawer. */
function DoneGoals({ projectId, ids }: { projectId: string; ids: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const actions = useBoardActions();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        data-testid="goals-done-toggle"
        data-count={ids.length}
        className="flex h-7 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-ui-sm text-text-muted outline-none hover:bg-s3-fill hover:text-text focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="done" size="sm" aria-hidden="true" />
        {doneGoalsText(ids.length)}
        <Icon name="chevronDown" size="sm" aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent data-testid="goals-done-list" aria-label={doneGoalsText(ids.length)} align="start" className="w-72 p-1">
        <ul className="flex max-h-80 flex-col overflow-y-auto">
          {ids.map((id) => (
            <DoneGoalRow
              key={id}
              projectId={projectId}
              goalId={id}
              onOpen={() => {
                setOpen(false);
                actions.openDrawer(id);
              }}
            />
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

function DoneGoalRow({ projectId, goalId, onOpen }: { projectId: string; goalId: string; onOpen: () => void }) {
  const goal = useBoardCard(projectId, goalId);
  if (goal === undefined) return null;
  return (
    <li>
      <button
        type="button"
        data-testid="goals-done-row"
        data-goal-id={goalId}
        onClick={onOpen}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-ui-sm outline-none hover:bg-s3-fill focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <Icon name="goal" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-text">{goal.title}</span>
        <GoalProgress projectId={projectId} goalId={goalId} />
      </button>
    </li>
  );
}

/** The toolbar's "New goal": a title input; Enter makes the goal and opens its drawer. */
function NewGoalInput({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actions = useBoardActions();
  const submit = useCallback(async () => {
    const trimmed = title.trim();
    if (trimmed === "") {
      onDone();
      return;
    }
    setBusy(true);
    const r = await createCard(projectId, "backlog", trimmed, undefined, { kind: "goal" });
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onDone();
    actions.openDrawer(r.card.id);
  }, [title, projectId, onDone, actions]);
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === "Enter") {
        e.preventDefault();
        if (!busy) void submit();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onDone();
      }
    },
    [busy, submit, onDone],
  );
  return (
    <span className="flex min-w-48 flex-col">
      <input
        data-testid="new-goal-input"
        aria-label={`${COPY.newGoal} title`}
        autoFocus
        value={title}
        maxLength={CARD_TITLE_MAX}
        disabled={busy}
        placeholder={COPY.titlePlaceholder}
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (!busy && title.trim() === "") onDone();
        }}
        className="h-7 w-56 rounded-full border border-sidebar-line bg-surface-2 px-3 text-ui-sm text-text outline-none placeholder:text-text-muted focus:border-text-muted"
      />
      {error !== null ? (
        <span data-testid="new-goal-error" role="alert" className="mt-1 text-ui-xs text-status-danger">
          {error}
        </span>
      ) : null}
    </span>
  );
}

/** The goals strip (`goals-strip`): nothing while the board has no goal and no new one is typed. */
export function GoalsStrip({ projectId }: { projectId: string }) {
  const ids = useGoalIds(projectId);
  const filter = useGoalFilter(projectId);
  // Which goals are done, as a string so the strip re-renders only when that changes.
  const doneKey = useBoardSelect(projectId, (_shown, card) => splitGoals(ids, card).done.join("\n"));
  const { active, done } = useMemo(() => {
    const doneIds = doneKey === "" ? [] : doneKey.split("\n");
    // The goal the board is filtered to keeps its chip when it turns done, so the filter can be cleared.
    return {
      active: ids.filter((id) => !doneIds.includes(id) || id === filter),
      done: doneIds.filter((id) => id !== filter),
    };
  }, [ids, doneKey, filter]);
  const [adding, setAdding] = useState(false);
  const request = useNewGoalRequest(projectId);
  const seenRequest = useRef(request);
  useEffect(() => {
    if (request === seenRequest.current) return;
    seenRequest.current = request;
    setAdding(true);
  }, [request]);
  const stopAdding = useCallback(() => setAdding(false), []);
  // A board that goes away leaves no goal filter behind; a goal that is gone (deleted, archived)
  // filters nothing any more.
  useEffect(() => () => setGoalFilter(projectId, null), [projectId]);
  useEffect(() => {
    if (filter !== null && !ids.includes(filter)) setGoalFilter(projectId, null);
  }, [filter, ids, projectId]);
  if (ids.length === 0 && !adding) return null;
  return (
    <section
      data-testid="goals-strip"
      data-count={ids.length}
      aria-label={COPY.strip}
      className="flex min-w-0 flex-wrap items-center gap-2 border-b border-sidebar-line px-4 py-2"
    >
      {active.map((id) => (
        <GoalChip key={id} projectId={projectId} goalId={id} active={filter === id} />
      ))}
      {done.length > 0 ? <DoneGoals projectId={projectId} ids={done} /> : null}
      {adding ? <NewGoalInput projectId={projectId} onDone={stopAdding} /> : null}
    </section>
  );
}
