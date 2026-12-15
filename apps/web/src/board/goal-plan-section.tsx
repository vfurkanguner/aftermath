import { type BoardCard, GOAL_PLAN_CARDS_MAX, GOAL_PLAN_SIZES, type GoalPlan, type GoalPlanSize } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { StatusBadge } from "@/components/ui/status";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { useBoardCard, useBoardSelect } from "@/data/board";
import {
  approveGoalPlan,
  discardGoalPlan,
  getGoalAutoApprove,
  getGoalPlan,
  planGoal,
  saveGoalPlan,
  setGoalAutoApprove,
} from "@/data/goal-plans";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { useSignIn } from "@/settings/sign-in-section";
import { DrawerSection } from "./card-drawer/drawer-section";
import { planStepsDone } from "./goal-view";
import { addCard, depLabel, type DraftCard, draftChanged, editCard, moveCard, removeCard, SIZE_LABELS, toggleDep } from "./goal-plan-draft";

/*
 * Goals 3 (2026-12-11): the goal drawer's Plan section. "Plan this goal" starts the planning run
 * (a read-only turn in the goal's own chat); its plan shows here as editable draft cards (edit,
 * delete, reorder, add, which cards each waits on), with the planner's reasons. Approve makes the
 * cards in To do; Discard drops the draft. A goal with cards offers "Re-plan". The planner's text
 * is shown as text only.
 *
 * UI v2 (`docs/design/ui-v2/GoalDrawer.dc.html`): an applied plan reads as its numbered steps, each
 * number in the goal's hue once its card is done, with who approved it at the heading's end. The
 * project's "Approve goal plans automatically" is its own row at the drawer's end
 * (`GoalAutoApproveRow`).
 */

export const PLAN_COPY = {
  title: "Plan",
  plan: "Plan this goal",
  replan: "Re-plan",
  planning: "Planning…",
  planningHint: "The goal's agent is reading the brief and the repo. Its plan shows here for your approval.",
  noPlan: "Not planned yet",
  noPlanHint: "Let the goal's agent propose its cards (1 to 7, with their order). You review and approve them.",
  draft: "Draft",
  applied: "Applied",
  appliedAuto: "Applied automatically",
  failed: "Planning failed",
  single: "Kept as one card: splitting this goal is not warranted.",
  reasons: "Why this split",
  approve: "Approve",
  discard: "Discard",
  addCard: "Add card",
  remove: "Delete card",
  up: "Move up",
  down: "Move down",
  cardTitle: "Title",
  description: "Description",
  size: "Size",
  waitsOn: "Waits on",
  adjusts: "Adjusts an existing card",
  auto: "Approve goal plans automatically",
  autoTitle: "Agents start the cards of a new plan without waiting",
  appliedCards: (n: number) => `${n} card${n === 1 ? "" : "s"} made or adjusted in To do.`,
  approvedBy: (name: string) => `Approved by ${name}`,
  approvedAuto: "Approved automatically",
  steps: "Plan steps",
  you: "you",
} as const;

const SAVE_DELAY_MS = 600;

export function GoalPlanSection({ projectId, goal }: { projectId: string; goal: BoardCard }) {
  const summary = goal.plan;
  const [plan, setPlan] = useState<GoalPlan | null>(null);
  const [draft, setDraft] = useState<DraftCard[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const stored = useRef<DraftCard[]>([]);
  const signIn = useSignIn();

  // The plan is read again whenever the board says it moved (state or time).
  const version = summary === undefined ? "none" : `${summary.state}@${summary.updatedAt}`;
  useEffect(() => {
    let live = true;
    void getGoalPlan(goal.id).then((r) => {
      if (!live) return;
      if (!r.ok) return setError(r.error);
      setPlan(r.plan);
      const cards = r.plan?.state === "draft" ? [...r.plan.cards] : [];
      stored.current = cards;
      setDraft(cards);
    });
    return () => {
      live = false;
    };
  }, [goal.id, version]);

  // The owner's edits are saved shortly after they stop typing (Approve sends them anyway).
  useEffect(() => {
    if (plan?.state !== "draft" || !draftChanged(draft, stored.current)) return;
    const timer = setTimeout(() => {
      void saveGoalPlan(goal.id, draft).then((r) => {
        if (!r.ok) return setError(r.error);
        stored.current = draft;
        setError(null);
      });
    }, SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [draft, plan?.state, goal.id]);

  const start = useCallback(async () => {
    setBusy(true);
    setError(null);
    const r = await planGoal(goal.id);
    setBusy(false);
    if (!r.ok) setError(r.error);
    else setPlan(r.plan);
  }, [goal.id]);

  const approve = useCallback(async () => {
    setBusy(true);
    const r = await approveGoalPlan(goal.id, draft);
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setError(null);
    setPlan(r.plan);
  }, [goal.id, draft]);

  const discard = useCallback(async () => {
    setBusy(true);
    const ok = await discardGoalPlan(goal.id);
    setBusy(false);
    if (ok) {
      setPlan(null);
      setDraft([]);
      stored.current = [];
    }
  }, [goal.id]);

  const hasCards = (goal.progress?.total ?? 0) > 0;
  const state = plan?.state ?? null;
  const startLabel = hasCards || state === "applied" ? PLAN_COPY.replan : PLAN_COPY.plan;
  const canStart = state !== "planning" && state !== "draft";
  // Who approved it: the owner is this Mac's sign-in (a remote window never learns it: "you").
  const ownerName = isRemoteWindow() ? PLAN_COPY.you : (signIn.state.name ?? signIn.state.email ?? PLAN_COPY.you);
  const approved =
    state === "applied" && plan !== null ? (plan.appliedBy === "auto" ? PLAN_COPY.approvedAuto : PLAN_COPY.approvedBy(ownerName)) : null;

  return (
    <DrawerSection
      icon="plan"
      title={PLAN_COPY.title}
      data-testid="goal-plan"
      data-state={state ?? "none"}
      action={
        approved !== null || canStart ? (
          <>
            {approved !== null ? (
              <span data-testid="goal-plan-approved" className="text-ui-sm text-text-muted">
                {approved}
              </span>
            ) : null}
            {canStart ? (
              <Button type="button" variant="ghost" size="xs" data-testid="goal-plan-start" disabled={busy} onClick={() => void start()}>
                <Icon name="plan" aria-hidden="true" />
                {startLabel}
              </Button>
            ) : null}
          </>
        ) : undefined
      }
    >
      <div className="flex flex-col gap-3">

        {error !== null ? (
          <p role="alert" data-testid="goal-plan-error" className="text-ui-sm text-status-danger">
            {error}
          </p>
        ) : null}

        {state === null ? (
          <EmptyState icon="plan" title={PLAN_COPY.noPlan} description={PLAN_COPY.noPlanHint} data-testid="goal-plan-empty" />
        ) : state === "planning" ? (
          <div data-testid="goal-plan-planning" className="flex items-start gap-2 text-ui-sm text-text-muted">
            <Spinner className="mt-0.5" />
            <span className="flex flex-col gap-0.5">
              <span className="text-text">{PLAN_COPY.planning}</span>
              <span>{PLAN_COPY.planningHint}</span>
            </span>
          </div>
        ) : state === "failed" ? (
          <div className="flex flex-col gap-2">
            <StatusBadge dot tone="danger" className="self-start">
              {PLAN_COPY.failed}
            </StatusBadge>
            {plan?.error ? (
              <p data-testid="goal-plan-failure" className="text-ui-sm whitespace-pre-wrap text-text-muted">
                {plan.error}
              </p>
            ) : null}
            <Button type="button" variant="ghost" size="xs" className="self-start" disabled={busy} onClick={() => void discard()}>
              {PLAN_COPY.discard}
            </Button>
          </div>
        ) : state === "applied" && plan !== null ? (
          <div className="flex flex-col gap-2" data-testid="goal-plan-applied" data-applied-by={plan.appliedBy ?? undefined}>
            {plan.cards.length > 0 ? (
              <PlanSteps projectId={projectId} plan={plan} />
            ) : (
              <p className="text-ui-sm text-text-muted">{PLAN_COPY.appliedCards(plan.appliedCardIds.length)}</p>
            )}
            <Reasons plan={plan} />
          </div>
        ) : plan !== null ? (
          <DraftEditor projectId={projectId} plan={plan} draft={draft} onChange={setDraft} busy={busy} onApprove={approve} onDiscard={discard} />
        ) : null}
      </div>
    </DrawerSection>
  );
}

/** An applied plan's steps, numbered; a step's number is in the goal's hue once its card is done. */
function PlanSteps({ projectId, plan }: { projectId: string; plan: GoalPlan }) {
  // As one string, so the steps re-render only when one of their cards is done or undone.
  const flags = useBoardSelect(projectId, (_shown, card) => planStepsDone(plan, card).map((x) => (x ? "1" : "0")).join(""));
  const done = plan.cards.map((_, i) => flags[i] === "1");
  return (
    <div className="rounded-card border border-border bg-surface px-4 py-3.5">
      <ol data-testid="goal-plan-steps" aria-label={PLAN_COPY.steps} className="flex flex-col gap-2">
        {plan.cards.map((step, i) => (
          <li key={step.key} data-testid="goal-plan-step" data-done={done[i] ? "true" : undefined} className="flex gap-2.5 text-ui-base text-text">
            <span
              data-done={done[i] ? "true" : undefined}
              className="goal-plan-step-num inline-flex size-5 shrink-0 items-center justify-center rounded-md font-mono text-ui-xs tabular-nums"
            >
              {i + 1}
            </span>
            <span className="min-w-0 break-words">{step.title}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/**
 * The project's "Approve goal plans automatically" (UI v2: the goal drawer's last row): with it on,
 * a new plan's cards are made and started without waiting for the owner.
 */
export function GoalAutoApproveRow({ projectId }: { projectId: string }) {
  const [auto, setAuto] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void getGoalAutoApprove(projectId).then((v) => {
      if (live) setAuto(v);
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  const toggle = useCallback(
    async (on: boolean) => {
      setAuto(on);
      if (!(await setGoalAutoApprove(projectId, on))) setAuto(!on);
    },
    [projectId],
  );
  return (
    <label data-testid="goal-plan-auto-row" className="flex items-center gap-4">
      <span className="flex min-w-0 flex-1 flex-col gap-0.75">
        <span className="text-ui-base text-text">{PLAN_COPY.auto}</span>
        <span className="text-ui-sm text-text-muted">{PLAN_COPY.autoTitle}</span>
      </span>
      <Switch
        data-testid="goal-plan-auto"
        aria-label={PLAN_COPY.auto}
        checked={auto === true}
        disabled={auto === null}
        onCheckedChange={(on) => void toggle(on)}
      />
    </label>
  );
}

function Reasons({ plan }: { plan: GoalPlan }) {
  if (plan.reasons.trim() === "" && !plan.single) return null;
  return (
    <div className="flex flex-col gap-1 rounded-md bg-surface-2 px-3 py-2" data-testid="goal-plan-reasons">
      {plan.single ? <p className="text-ui-sm text-text">{PLAN_COPY.single}</p> : null}
      {plan.reasons.trim() !== "" ? (
        <>
          <span className="text-ui-xs text-text-muted">{PLAN_COPY.reasons}</span>
          <p className="text-ui-sm whitespace-pre-wrap text-text">{plan.reasons}</p>
        </>
      ) : null}
    </div>
  );
}

function DraftEditor({
  projectId,
  plan,
  draft,
  onChange,
  busy,
  onApprove,
  onDiscard,
}: {
  projectId: string;
  plan: GoalPlan;
  draft: DraftCard[];
  onChange: (cards: DraftCard[]) => void;
  busy: boolean;
  onApprove: () => Promise<void>;
  onDiscard: () => Promise<void>;
}) {
  return (
    <div className="flex flex-col gap-3" data-testid="goal-plan-draft">
      <StatusBadge dot tone="info" className="self-start">
        {PLAN_COPY.draft}
      </StatusBadge>
      <Reasons plan={plan} />
      <ol className="flex flex-col gap-2">
        {draft.map((card, i) => (
          <DraftRow
            key={card.key}
            projectId={projectId}
            card={card}
            index={i}
            cards={draft}
            onChange={onChange}
          />
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid="goal-plan-add"
          disabled={draft.length >= GOAL_PLAN_CARDS_MAX}
          onClick={() => onChange(addCard(draft))}
        >
          <Icon name="add" aria-hidden="true" />
          {PLAN_COPY.addCard}
        </Button>
        <span className="flex-1" />
        <Button type="button" variant="ghost" size="sm" data-testid="goal-plan-discard" disabled={busy} onClick={() => void onDiscard()}>
          {PLAN_COPY.discard}
        </Button>
        <Button type="button" size="sm" data-testid="goal-plan-approve" disabled={busy || draft.length === 0} onClick={() => void onApprove()}>
          <Icon name="check" aria-hidden="true" />
          {PLAN_COPY.approve}
        </Button>
      </div>
    </div>
  );
}

function ExistingTitle({ projectId, id }: { projectId: string; id: string }) {
  const card = useBoardCard(projectId, id);
  return <>{card?.title ?? id}</>;
}

function DraftRow({
  projectId,
  card,
  index,
  cards,
  onChange,
}: {
  projectId: string;
  card: DraftCard;
  index: number;
  cards: DraftCard[];
  onChange: (cards: DraftCard[]) => void;
}) {
  const others = cards.filter((c) => c.key !== card.key);
  const existingDeps = card.dependsOn.filter((d) => !cards.some((c) => c.key === d));
  return (
    <li data-testid="goal-plan-card" data-key={card.key} className="flex flex-col gap-2 rounded-md border border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-ui-xs text-text-muted tabular-nums">{index + 1}</span>
        <Input
          data-testid="goal-plan-card-title"
          aria-label={PLAN_COPY.cardTitle}
          value={card.title}
          onChange={(e) => onChange(editCard(cards, card.key, { title: e.target.value }))}
          className="h-7 flex-1 text-ui-sm"
        />
        <select
          data-testid="goal-plan-card-size"
          aria-label={PLAN_COPY.size}
          value={card.size}
          onChange={(e) => onChange(editCard(cards, card.key, { size: e.target.value as GoalPlanSize }))}
          className="h-7 rounded-md border border-border bg-control px-1.5 text-ui-sm"
        >
          {GOAL_PLAN_SIZES.map((s) => (
            <option key={s} value={s} title={SIZE_LABELS[s]}>
              {s}
            </option>
          ))}
        </select>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={PLAN_COPY.up} title={PLAN_COPY.up} disabled={index === 0} onClick={() => onChange(moveCard(cards, card.key, -1))}>
          <Icon name="chevronUp" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={PLAN_COPY.down}
          title={PLAN_COPY.down}
          disabled={index === cards.length - 1}
          onClick={() => onChange(moveCard(cards, card.key, 1))}
        >
          <Icon name="chevronDown" aria-hidden="true" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid="goal-plan-card-remove"
          aria-label={PLAN_COPY.remove}
          title={PLAN_COPY.remove}
          onClick={() => onChange(removeCard(cards, card.key))}
        >
          <Icon name="delete" aria-hidden="true" />
        </Button>
      </div>
      {card.cardId !== undefined ? <span className="text-ui-xs text-text-muted">{PLAN_COPY.adjusts}</span> : null}
      <Textarea
        data-testid="goal-plan-card-description"
        aria-label={PLAN_COPY.description}
        value={card.description}
        rows={3}
        onChange={(e) => onChange(editCard(cards, card.key, { description: e.target.value }))}
        className="min-h-16 text-ui-sm"
      />
      {others.length > 0 || existingDeps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-ui-xs text-text-muted">
          <span>{PLAN_COPY.waitsOn}</span>
          {others.map((o) => {
            const on = card.dependsOn.includes(o.key);
            return (
              <button
                key={o.key}
                type="button"
                data-testid="goal-plan-card-dep"
                aria-pressed={on}
                onClick={() => onChange(toggleDep(cards, card.key, o.key))}
                className={cn(
                  "max-w-40 truncate rounded-full border px-2 py-0.5 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  on ? "border-tint-fill bg-tint-fill/15 text-text" : "border-border hover:bg-surface-2",
                )}
              >
                {depLabel(o.key, cards, () => undefined)}
              </button>
            );
          })}
          {existingDeps.map((d) => (
            <button
              key={d}
              type="button"
              aria-pressed={true}
              onClick={() => onChange(toggleDep(cards, card.key, d))}
              className="max-w-40 truncate rounded-full border border-tint-fill bg-tint-fill/15 px-2 py-0.5 text-text outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <ExistingTitle projectId={projectId} id={d} />
            </button>
          ))}
        </div>
      ) : null}
    </li>
  );
}
