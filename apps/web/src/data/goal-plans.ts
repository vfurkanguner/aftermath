import type { GoalPlan, GoalPlanCard } from "@aftermath/contracts";
import { pushNoticeToast } from "@/board/toast-store";
import { actionErrorCopy } from "./board";
import { call } from "./connection";

/*
 * Goals 3: the goal drawer's plan calls. A refused plan action (`GoalPlanRefused`) carries its own
 * words (the server's rule text); anything else reads as the board's action errors do.
 */

const tagOf = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "_tag" in error && typeof error._tag === "string" ? error._tag : undefined;

export const planErrorCopy = (error: unknown): string =>
  tagOf(error) === "GoalPlanRefused" && typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message
    : actionErrorCopy(error);

export type PlanResult = { readonly ok: true; readonly plan: GoalPlan | null } | { readonly ok: false; readonly error: string };

const result = (r: { readonly ok: true; readonly value: GoalPlan | null } | { readonly ok: false; readonly error: unknown }): PlanResult =>
  r.ok ? { ok: true, plan: r.value } : { ok: false, error: planErrorCopy(r.error) };

export const getGoalPlan = async (goalId: string): Promise<PlanResult> => result(await call((c) => c.GetGoalPlan({ goalId })));

/** "Plan this goal" / "Re-plan": a refusal is shown as a toast too. */
export const planGoal = async (goalId: string): Promise<PlanResult> => {
  const r = result(await call((c) => c.PlanGoal({ goalId })));
  if (!r.ok) pushNoticeToast(r.error);
  return r;
};

export const saveGoalPlan = async (goalId: string, cards: ReadonlyArray<GoalPlanCard>): Promise<PlanResult> =>
  result(await call((c) => c.SaveGoalPlan({ goalId, cards: [...cards] })));

export const approveGoalPlan = async (goalId: string, cards: ReadonlyArray<GoalPlanCard>): Promise<PlanResult> =>
  result(await call((c) => c.ApproveGoalPlan({ goalId, cards: [...cards] })));

export const discardGoalPlan = async (goalId: string): Promise<boolean> => {
  const r = await call((c) => c.DiscardGoalPlan({ goalId }));
  if (!r.ok) pushNoticeToast(planErrorCopy(r.error));
  return r.ok;
};

export const getGoalAutoApprove = async (projectId: string): Promise<boolean | null> => {
  const r = await call((c) => c.GetGoalSettings({ projectId }));
  return r.ok ? r.value.autoApprove : null;
};

export const setGoalAutoApprove = async (projectId: string, autoApprove: boolean): Promise<boolean> => {
  const r = await call((c) => c.SetGoalSettings({ projectId, autoApprove }));
  if (!r.ok) pushNoticeToast(planErrorCopy(r.error));
  return r.ok;
};
