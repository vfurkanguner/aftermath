import { useAccounts } from "@/data/accounts";
import { useBoardAutoRounds } from "@/data/board";
import { useAgents } from "@/data/store";
import { AgentSection } from "./card-drawer/agent-section";
import { CardMetaBar, cardMetaOf } from "./card-drawer/card-meta-bar";
import { DependenciesSection } from "./card-drawer/dependencies-section";
import { DescriptionSection } from "./card-drawer/description-section";
import { DrawerActions } from "./card-drawer/drawer-actions";
import { DrawerHeader } from "./card-drawer/drawer-header";
import { ActivitySection, ProgressSection, RunsSection } from "./card-drawer/history-sections";
import { ImagesSection } from "./card-drawer/images-section";
import { DRAWER_COPY, useCardDrawer } from "./card-drawer/use-card-drawer";
import { WorktreeSection } from "./card-drawer/worktree-section";
import { CardReview } from "./card-review";
import { CardTests } from "./card-tests";
import { ConfirmDialog } from "./confirm-dialog";
import { activityShown, runsError } from "./drawer-errors";

/** A section drawn elsewhere (review, tests): spaced like a `DrawerSection`, gone when it draws nothing. */
const SLOT = "py-4 last:pb-0 empty:hidden";

export interface CardDrawerProps {
  readonly projectId: string;
  readonly cardId: string;
  readonly onClose: () => void;
}

/**
 * The card drawer (`card-drawer`): a sheet at the right of the board panel. The title and the card's
 * properties stay on top, the sections scroll, the actions are pinned at the bottom. Its state lives
 * in `useCardDrawer`; the parts under `card-drawer/` only draw it. Escape closes it; focus stays
 * inside it while it is open and goes back to the card when it closes.
 */
export function CardDrawer({ projectId, cardId, onClose }: CardDrawerProps) {
  const d = useCardDrawer({ projectId, cardId, onClose });
  const agents = useAgents();
  const accounts = useAccounts();
  const { detail, live, shown, worktree, actions } = d;
  const maxRounds = useBoardAutoRounds(projectId);

  return (
    <div
      ref={d.refs.rootRef}
      data-testid="card-drawer"
      data-card-id={cardId}
      role="dialog"
      aria-modal="false"
      aria-label="Card details"
      onKeyDown={d.onKeyDown}
      className="absolute inset-y-0 right-0 z-20 flex w-[min(440px,100%)] flex-col border-l border-border bg-surface"
    >
      <DrawerHeader
        title={d.title}
        titleRef={d.refs.titleRef}
        onTitleChange={d.editTitle}
        onTitleBlur={d.flush}
        onClose={d.close}
      >
        {live !== undefined ? <CardMetaBar {...cardMetaOf(live, agents)} /> : null}
      </DrawerHeader>

      <div className="flex min-h-0 flex-1 flex-col divide-y divide-border overflow-y-auto px-4 py-4">
        {d.loadError !== null && detail === null ? (
          <p role="alert" className="pb-4 text-[12px] text-danger">
            {d.loadError}
          </p>
        ) : null}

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
        />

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
          <AgentSection card={live ?? shown} agents={agents} accounts={accounts} onChange={(p) => void d.update(p)} />
        ) : null}

        {live !== undefined ? (
          <DependenciesSection
            projectId={projectId}
            cardId={cardId}
            dependsOn={live.dependsOn}
            onChange={(dependsOn) => d.update({ dependsOn })}
          />
        ) : null}

        {worktree !== null && live !== undefined ? (
          <WorktreeSection card={live} worktree={worktree} projectId={projectId} onDetail={d.takeDetail} />
        ) : null}

        {detail !== null && detail.review !== null && live !== undefined ? (
          <div className={SLOT}>
            <CardReview
              card={live}
              review={detail.review}
              projectId={projectId}
              rounds={{ used: detail.autoRounds, max: maxRounds }}
            />
          </div>
        ) : null}

        {detail !== null && live !== undefined ? (
          <div className={SLOT}>
            <CardTests
              card={live}
              report={detail.testReport}
              sandboxSkips={detail.sandboxSkips ?? null}
              lastError={detail.lastError}
              onError={d.setActionError}
            />
          </div>
        ) : null}

        {detail !== null ? <ProgressSection progress={detail.progress} /> : null}
        {detail !== null ? <RunsSection runs={detail.runs} lastError={runsError(detail)} /> : null}
        {detail !== null ? <ActivitySection activity={activityShown(detail, live?.badge)} /> : null}
      </div>

      <DrawerActions
        busy={d.busy}
        canOpenThread={live?.threadId != null}
        canResume={actions.canResume}
        canRetryReview={actions.canRetryReview}
        ruleFile={actions.ruleFile}
        canRunTests={actions.canRunTests}
        canStop={actions.canStop}
        canResumeNow={actions.canResumeNow}
        canRemoveWorktree={actions.canRemoveWorktree}
        retryRemoval={actions.retryRemoval}
        removeNote={d.removeNote}
        actionError={d.actionError}
        showCloseTerminals={d.terminalBlocked !== null && live?.threadId != null}
        onOpenThread={actions.openThread}
        onResume={actions.resume}
        onStop={actions.stop}
        onResumeNow={actions.resumeNow}
        onRemoveWorktree={actions.askRemoveWorktree}
        onCloseTerminals={actions.closeTerminalsAndRemove}
        onDelete={() => d.setDeleting(true)}
      />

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
        <label className="flex items-center gap-2 text-[13px] text-text">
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
