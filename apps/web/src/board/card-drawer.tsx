import { useCallback, useEffect, useMemo, useState } from "react";
import { PathScopeContext } from "@/markdown/local-lookups";
import { EmptyState } from "@/components/ui/empty-state";
import { Meter } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/segmented-control";
import { useAccounts } from "@/data/accounts";
import { addCardComment, mergeCard, useBoardAutoRounds, useBoardMergeAuto } from "@/data/board";
import { useAgents, useProject } from "@/data/store";
import { AgentOwner, AgentRows, agentForOwner } from "./card-drawer/agent-section";
import { BlockedHostsSection } from "./card-drawer/blocked-hosts-section";
import { DependenciesSection } from "./card-drawer/dependencies-section";
import { DescriptionSection } from "./card-drawer/description-section";
import { DetailList, DetailRow } from "./card-drawer/detail-row";
import { DrawerMoreMenu, DrawerNotices, DrawerPrimaryAction, type DrawerActionHandlers } from "./card-drawer/drawer-actions";
import { DrawerHeader, DrawerLastError } from "./card-drawer/drawer-header";
import { TicketLink } from "./card-drawer/ticket-link";
import { DRAWER_FRAME, DrawerSection } from "./card-drawer/drawer-section";
import {
  DRAWER_TAB_LABEL,
  DRAWER_TABS,
  type DrawerTab,
  defaultTab,
  drawerStatus,
  LAMP_TONE,
  openingTab,
  primaryAction,
  reviewCountTone,
  secondaryActions,
  testsCount,
} from "./card-drawer/drawer-status";
import { cn } from "@/lib/utils";
import { ActivitySection, ProgressSection, RunsSection } from "./card-drawer/history-sections";
import { ImagesSection } from "./card-drawer/images-section";
import { RiskRow } from "./card-drawer/risk-section";
import { AcceptanceRow, BugTestRow, PriorityRow, TypeRow } from "./card-drawer/fields-section";
import { DRAWER_COPY, useCardDrawer } from "./card-drawer/use-card-drawer";
import { BranchValue, WorktreeSection } from "./card-drawer/worktree-section";
import { WorkflowSection } from "./card-drawer/workflow-section";
import { CardReview } from "./card-review";
import { CardReviewChanges } from "./card-review-changes";
import { CardTests } from "./card-tests";
import { ConfirmDialog } from "./confirm-dialog";
import { GoalDrawer } from "./goal-drawer";
import { GoalLink } from "./parent-card";
import { activityShown, runsError } from "./drawer-errors";
import type { StatusTone } from "@/components/ui/status";
import type { CardComment, CardMerge } from "@aftermath/contracts";
import { useSignIn } from "@/settings/sign-in-section";
import { isRemoteWindow } from "@/remote/remote-config";
import { CommentsSection } from "./card-drawer/comments-section";
import { canMerge, MERGE_LAMP, mergeBadgeText, mergeTone } from "./merge-view";

export interface CardDrawerProps {
  readonly projectId: string;
  readonly cardId: string;
  readonly onClose: () => void;
}

const COPY = {
  details: "Details",
  branch: "Branch",
  rounds: "Rounds",
  merge: "Merge",
  noReview: "No review yet",
  noReviewHint: "The card is reviewed when its agent's run ends, with the board's pipeline on.",
  noTests: "No test report yet",
  noTestsHint: "The suite runs when the card reaches Test.",
  noActivity: "Nothing yet",
  noActivityHint: "Runs and what agents do to the card show here.",
  tabs: "Card sections",
  you: "You",
  owner: "Owner",
  /** The board's kind after the project's name; boards are local until sharing lands (Goal 5). */
  board: "Local project",
} as const;

const NO_COMMENTS: ReadonlyArray<CardComment> = [];

/** A merge state's tone: merged is a success, a refusal or conflict says so, else its lamp's. */
const mergeStatusTone = (merge: CardMerge): StatusTone => {
  const tone = mergeTone(merge);
  if (tone === "danger") return "danger";
  if (tone === "warn") return "warning";
  return merge.state === "merged" ? "success" : LAMP_TONE[MERGE_LAMP[merge.state]];
};

/** Up to this many automatic rounds, the meter is one short bar per round (UI v2); more, one bar. */
const ROUND_SEGMENTS_MAX = 10;

/** The merge state as words, coloured only when it says something went right or wrong. */
const MERGE_TEXT: Readonly<Partial<Record<StatusTone, string>>> = {
  success: "text-status-success",
  danger: "text-status-danger",
  warning: "text-status-warning",
};


/** While a run is going, the header's "running 12 m" is re-read every half minute. */
const TICK_MS = 30_000;
const useNow = (ticking: boolean): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(id);
  }, [ticking]);
  return now;
};

/**
 * The card drawer (`card-drawer`): a sheet at the right of the board panel (UI 5). The header
 * holds the title, one status line with the one action for the card's state, and what went
 * wrong; under it five tabs (Overview · Comments · Review · Tests · Activity) scroll; 620 px wide (UI v2). It opens on the tab
 * that explains the card's state, picked once as it opens (`openingTab`): a later state change
 * never switches tabs under the owner. Its state lives in `useCardDrawer`;
 * the parts under `card-drawer/` only draw it. Escape closes it; focus stays inside it while it is
 * open and goes back to the card when it closes.
 */
export function CardDrawer({ projectId, cardId, onClose }: CardDrawerProps) {
  const d = useCardDrawer({ projectId, cardId, onClose });
  const agents = useAgents();
  const project = useProject(projectId);
  const accounts = useAccounts();
  const signIn = useSignIn();
  const { detail, live, shown, worktree, actions } = d;
  const maxRounds = useBoardAutoRounds(projectId);
  const mergeAuto = useBoardMergeAuto(projectId);
  // Per card: the board mounts a new drawer for each card (`key={cardId}`), so neither carries over.
  const [picked, setPicked] = useState<DrawerTab | null>(null);
  const [merging, setMerging] = useState(false);

  const rounds = { used: detail?.autoRounds ?? 0, max: maxRounds };
  // Segments only when there are some (rounds off: max 0 draws the plain bar, kept narrow).
  const segmentedRounds = rounds.max > 0 && rounds.max <= ROUND_SEGMENTS_MAX;
  const running = live?.badge === "running" || live?.badge === "reviewing";
  const now = useNow(running);
  const status = live !== undefined ? drawerStatus(live, detail?.runs ?? [], rounds, now, detail?.testReport ?? null) : null;
  // The opening tab is picked once, when the card and its detail are read; until then, the live guess.
  const opening = openingTab(live, detail, detail !== null || d.loadError !== null);
  useEffect(() => {
    if (picked === null && opening !== null) setPicked(opening);
  }, [picked, opening]);
  const tab: DrawerTab = picked ?? opening ?? (live !== undefined ? defaultTab(live, detail) : "overview");

  const mergeable = live !== undefined && canMerge(live.column, live.merge, mergeAuto);
  const set = { ...actions, canMerge: mergeable };
  const primary = primaryAction(set);
  const secondary = secondaryActions(set);
  const merge = useCallback(() => {
    if (merging) return;
    setMerging(true);
    void mergeCard(cardId).finally(() => setMerging(false));
  }, [cardId, merging]);
  const handlers: DrawerActionHandlers = {
    onResume: actions.resume,
    onStop: actions.stop,
    onResumeNow: actions.resumeNow,
    onMerge: merge,
    onRemoveWorktree: actions.askRemoveWorktree,
  };
  const words = { ruleFile: actions.ruleFile, retryRemoval: actions.retryRemoval, merging };
  const lastError = detail !== null ? runsError(detail) : null;
  const findings = detail?.review?.report?.findings.length ?? 0;
  const reviewTone = reviewCountTone(detail?.review?.report?.verdict);
  const failed = testsCount(live?.badge, detail?.testReport);
  const activity = detail !== null ? activityShown(detail, live?.badge) : [];
  const cardMerge = live?.merge ?? null;
  const comments = detail?.comments ?? NO_COMMENTS;
  const postComment = useCallback((body: string, parentId: string | null) => addCardComment(cardId, body, parentId), [cardId]);
  // The owner's name is this Mac's sign-in (host only): a remote window never learns the host
  // owner's, so it labels the owner's comments "Owner" and its own composer "You".
  const remote = isRemoteWindow();
  const ownerName = remote ? COPY.owner : (signIn.state.name ?? signIn.state.email ?? COPY.you);
  const viewerName = remote ? COPY.you : ownerName;
  // Paths in the description: read from the card's checkout (its chat's worktree), else the project root.
  const cardThreadId = live?.threadId ?? null;
  const pathScope = useMemo(() => ({ projectId, threadId: cardThreadId }), [projectId, cardThreadId]);

  const noReview = <EmptyState icon="review" title={COPY.noReview} description={COPY.noReviewHint} />;

  // Goals 2: a goal has no runs, review or tests: its own drawer (progress, cards, plan).
  if (live?.kind === "goal") return <GoalDrawer projectId={projectId} goal={live} d={d} />;

  return (
    <div
      ref={d.refs.rootRef}
      data-testid="card-drawer"
      data-card-id={cardId}
      data-tab={tab}
      role="dialog"
      aria-modal="false"
      aria-label="Card details"
      onKeyDown={d.onKeyDown}
      className={DRAWER_FRAME}
    >
      <DrawerHeader
        title={d.title}
        titleRef={d.refs.titleRef}
        onTitleChange={d.editTitle}
        onTitleBlur={d.flush}
        onClose={d.close}
        onOpenThread={live?.threadId != null ? actions.openThread : null}
        menu={<DrawerMoreMenu actions={secondary} busy={d.busy} words={words} handlers={handlers} onDelete={() => d.setDeleting(true)} />}
        column={live?.column ?? null}
        status={status}
        primary={primary !== null ? <DrawerPrimaryAction action={primary} busy={d.busy} words={words} handlers={handlers} /> : null}
        goal={live?.parentId !== undefined ? <GoalLink projectId={projectId} goalId={live.parentId} /> : null}
        place={project !== undefined ? `${project.name} · ${COPY.board}` : null}
        cardKey={live?.key}
        agent={live !== undefined ? <AgentOwner card={live} agents={agents} accounts={accounts} /> : null}
      >
        {d.loadError !== null && detail === null ? (
          <p role="alert" className="text-ui-base text-status-danger">
            {d.loadError}
          </p>
        ) : null}
        {live?.issueKey !== undefined ? <TicketLink card={live} /> : null}
        {lastError !== null ? <DrawerLastError error={lastError} /> : null}
        <DrawerNotices
          removeNote={d.removeNote}
          actionError={d.actionError}
          showCloseTerminals={d.terminalBlocked !== null && live?.threadId != null}
          busy={d.busy}
          onCloseTerminals={actions.closeTerminalsAndRemove}
        />
      </DrawerHeader>

      <Tabs
        value={tab}
        onValueChange={(v) => setPicked(v as DrawerTab)}
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="mt-1.5 shrink-0 border-b border-sidebar-line px-6">
          <TabsList variant="underline" aria-label={COPY.tabs} className="h-10 border-b-0 outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
            {DRAWER_TABS.map((t) => {
              const count = t === "review" ? findings : t === "tests" ? failed : t === "comments" ? comments.length : 0;
              const tone = t === "tests" ? "danger" : t === "comments" ? "neutral" : reviewTone;
              return (
                <TabsTrigger key={t} variant="underline" value={t} data-testid="drawer-tab" data-tab={t}>
                  {DRAWER_TAB_LABEL[t]}
                  {count > 0 ? (
                    <span
                      data-testid="drawer-tab-count"
                      data-tone={tone}
                      className="text-ui-sm font-normal text-text-muted tabular-nums"
                    >
                      {count}
                    </span>
                  ) : null}
                </TabsTrigger>
              );
            })}
          </TabsList>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {/* Every tab stays mounted (the description's editor keeps its value; a test error's
              set-up lookup runs once); the inactive ones are hidden. */}
          <TabsContent value="overview" forceMount data-testid="drawer-tab-overview" className="flex flex-col gap-6 px-6 pt-5 pb-7 data-[state=inactive]:hidden">
            <BlockedHostsSection projectId={projectId} activity={activity} />
            <PathScopeContext.Provider value={pathScope}>
            <DescriptionSection
              cardId={cardId}
              description={d.description}
              mode={d.descriptionMode}
              onModeChange={d.setDescriptionMode}
              onChange={d.editDescription}
              onBlur={d.flush}
              textareaRef={d.refs.descriptionRef}
              fieldError={d.fieldError}
              editedNote={detail?.editedSinceLastRun === true ? DRAWER_COPY.edited : null}
              plainText={live?.source !== undefined && live.source !== "aftermath"}
            />
            </PathScopeContext.Provider>

            <ImagesSection
              images={d.images}
              uploading={d.uploading}
              room={d.room}
              disabled={d.busy}
              error={d.imageError}
              fileRef={d.refs.fileRef}
              onFiles={(e) => void d.onFiles(e)}
              onRemove={(id) => void d.removeImage(id)}
            />

            {shown !== undefined ? (
              <DrawerSection title={COPY.details} data-testid="drawer-details">
                <DetailList data-testid="drawer-meta">
                  <AgentRows card={live ?? shown} agents={agents} accounts={accounts} onChange={(p) => void d.update(p)} />
                  <DetailRow label={COPY.branch}>
                    <BranchValue card={live ?? shown} worktree={worktree} projectId={projectId} />
                  </DetailRow>
                  {live !== undefined ? (
                    <DependenciesSection
                      projectId={projectId}
                      cardId={cardId}
                      dependsOn={live.dependsOn}
                      onChange={(dependsOn) => d.update({ dependsOn })}
                    />
                  ) : null}
                  <DetailRow label={COPY.rounds}>
                    <Meter
                      value={Math.min(rounds.used, rounds.max)}
                      max={Math.max(rounds.max, 1)}
                      segments={segmentedRounds ? rounds.max : undefined}
                      tone={rounds.max > 0 && rounds.used >= rounds.max ? "warning" : "info"}
                      aria-label="Automatic rounds used"
                      valueText={`${rounds.used} of ${rounds.max}`}
                      className={segmentedRounds ? undefined : "max-w-32 flex-1"}
                    />
                    <span data-testid="drawer-meta-rounds" className="shrink-0 font-mono text-ui-sm text-text-muted tabular-nums">{`${rounds.used}/${rounds.max}`}</span>
                  </DetailRow>
                  {live !== undefined ? <PriorityRow card={live} /> : null}
                  {live !== undefined ? <TypeRow card={live} /> : null}
                  {live !== undefined ? <BugTestRow card={live} /> : null}
                  {live !== undefined ? <AcceptanceRow card={live} /> : null}
                  {live !== undefined ? <RiskRow cardId={cardId} risk={live.risk ?? null} /> : null}
                  {cardMerge !== null && live !== undefined ? (
                    <DetailRow label={COPY.merge}>
                      <span
                        data-testid="drawer-meta-merge"
                        data-tone={mergeStatusTone(cardMerge)}
                        title={cardMerge.reason ?? mergeBadgeText(cardMerge, live.column)}
                        className={cn("min-w-0 truncate", MERGE_TEXT[mergeStatusTone(cardMerge)] ?? "text-text-muted")}
                      >
                        {mergeBadgeText(cardMerge, live.column)}
                      </span>
                    </DetailRow>
                  ) : null}
                  <WorkflowSection projectId={projectId} cardId={cardId} refreshKey={live?.updatedAt} />
                </DetailList>
              </DrawerSection>
            ) : null}

            {worktree !== null && live !== undefined ? (
              <WorktreeSection card={live} worktree={worktree} projectId={projectId} onDetail={d.takeDetail} />
            ) : null}

            {detail !== null ? <ProgressSection progress={detail.progress} /> : null}
          </TabsContent>

          <TabsContent value="comments" forceMount data-testid="drawer-tab-comments" className="min-h-full data-[state=inactive]:hidden">
            {live !== undefined ? (
              <CommentsSection post={postComment} agent={live.agent} comments={comments} ownerName={ownerName} viewerName={viewerName} onDetail={d.takeDetail} />
            ) : null}
          </TabsContent>

          <TabsContent value="review" forceMount data-testid="drawer-tab-review" className="flex flex-col gap-6 px-6 pt-5 pb-7 data-[state=inactive]:hidden">
            {/* Nothing until the detail is read: a reviewed card never flashes "No review yet". */}
            {detail === null ? null : detail.review !== null && live !== undefined ? (
              <CardReview card={live} review={detail.review} projectId={projectId} rounds={rounds} reviewer={agentForOwner(live, agents, accounts)} />
            ) : worktree === null ? (
              noReview
            ) : null}
            {live !== undefined && worktree !== null && live.threadId !== null ? (
              <CardReviewChanges card={live} threadId={live.threadId} projectId={projectId} agent={agents.find((a) => a.id === live.agent)?.label ?? "the agent"} visible={tab === "review"} empty={detail?.review === null ? noReview : null} />
            ) : null}
          </TabsContent>

          <TabsContent value="tests" forceMount data-testid="drawer-tab-tests" className="flex flex-col gap-6 px-6 pt-5 pb-7 data-[state=inactive]:hidden">
            {detail !== null && live !== undefined ? (
              <CardTests
                card={live}
                report={detail.testReport}
                sandboxSkips={detail.sandboxSkips ?? null}
                lastError={detail.lastError}
                onError={d.setActionError}
              />
            ) : null}
            {detail !== null && detail.testReport === null && live?.badge !== "test-error" && (detail.sandboxSkips ?? null) === null ? (
              <EmptyState icon="test" title={COPY.noTests} description={COPY.noTestsHint} />
            ) : null}
          </TabsContent>

          <TabsContent value="activity" forceMount data-testid="drawer-tab-activity" className="flex flex-col gap-6 px-6 pt-5 pb-7 data-[state=inactive]:hidden">
            {detail !== null ? <RunsSection runs={detail.runs} /> : null}
            {detail !== null ? <ActivitySection activity={activity} /> : null}
            {detail !== null && detail.runs.length === 0 && activity.length === 0 ? (
              <EmptyState icon="history" title={COPY.noActivity} description={COPY.noActivityHint} />
            ) : null}
          </TabsContent>
        </div>
      </Tabs>

      <ConfirmDialog
        open={d.removeStep === "confirm"}
        title={DRAWER_COPY.removeTitle}
        description={`The branch ${worktree?.branch ?? ""} and its commits are kept.`}
        confirmLabel="Remove"
        busy={d.busy}
        testId="drawer-remove-dialog"
        onConfirm={() => void d.removeWorktree(false)}
        onCancel={() => d.setRemoveStep("closed")}
      >
        <label className="flex items-center gap-2 text-ui-base text-text">
          <input
            type="checkbox"
            data-testid="drawer-delete-branch"
            checked={d.deleteBranch}
            onChange={(e) => d.setDeleteBranch(e.target.checked)}
          />
          {DRAWER_COPY.deleteBranch}
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={d.removeStep === "dirty"}
        title={DRAWER_COPY.removeTitle}
        description={DRAWER_COPY.removeDirty}
        confirmLabel="Discard changes and remove"
        danger
        busy={d.busy}
        testId="drawer-remove-dirty-dialog"
        onConfirm={() => void d.removeWorktree(true)}
        onCancel={() => d.setRemoveStep("closed")}
      />
      <ConfirmDialog
        open={d.deleting}
        title={DRAWER_COPY.deleteTitle}
        description={DRAWER_COPY.deleteText}
        confirmLabel="Delete card"
        danger
        busy={d.busy}
        testId="drawer-delete-dialog"
        onConfirm={() => void d.deleteCard()}
        onCancel={() => d.setDeleting(false)}
      />
    </div>
  );
}
