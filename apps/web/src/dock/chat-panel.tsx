import { type DockPanelParams, decodeDockPanelParams } from "@aftermath/contracts";
import type { IDockviewPanelProps } from "dockview-react";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChatArea } from "@/chat/chat-area";
import type { ReviewToggle } from "@/chat/chat-header";
import { isGeneralProjectId } from "@/data/store";
import { loadedReviewPane, loadReviewPane } from "@/review/load";
import {
  claimThread,
  convertDraft,
  focusComposerIn,
  hasFocusRequest,
  setComposerHidden,
  takeFocusRequest,
} from "./dock-store";

/**
 * The review pane's component: at once when its chunk is loaded (prefetched once a stat shows),
 * otherwise after loading it. Not `React.lazy`: a Suspense boundary holds revealed content back
 * for a throttle window (about 300 ms in React 19), which would sit inside the first-paint budget.
 */
function useReviewPane(open: boolean): {
  Pane: ReviewModule["ReviewPane"] | null;
  failed: boolean;
  retry: () => void;
} {
  const [mod, setMod] = useState(loadedReviewPane);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open || mod !== null) return;
    let alive = true;
    setFailed(false);
    loadReviewPane().then(
      (m) => {
        if (alive) setMod(m);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, [open, mod, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { Pane: mod?.ReviewPane ?? null, failed, retry };
}
type ReviewModule = NonNullable<ReturnType<typeof loadedReviewPane>>;

/**
 * The review column: beside the conversation while the panel (the `dock` container) is at
 * least 720 px wide, otherwise over it at full width (with a close button). The conversation
 * column is its own `panel` container, so its layout follows its own width, not the panel's.
 */
const REVIEW_COLUMN_CLASS =
  "absolute inset-0 z-10 flex bg-bg " +
  "@min-[720px]/dock:static @min-[720px]/dock:inset-auto @min-[720px]/dock:z-auto " +
  "@min-[720px]/dock:w-[min(50%,720px)] @min-[720px]/dock:min-w-[320px] " +
  "@min-[720px]/dock:shrink-0 @min-[720px]/dock:border-l @min-[720px]/dock:border-border";
/** Must match the `@min-[720px]/dock` breakpoint above. */
const REVIEW_SIDE_MIN_PX = 720;

/** Whether `ref`'s element is narrower than `px`, observed only while `enabled`. */
function useNarrowerThan(ref: RefObject<HTMLElement | null>, px: number, enabled: boolean): boolean {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!enabled || el === null) return;
    const ro = new ResizeObserver(() => {
      // A hidden (detached) panel measures 0: keep the last answer.
      if (el.isConnected && el.clientWidth > 0) setNarrow(el.clientWidth < px);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, px, enabled]);
  return narrow;
}

/** How many frames a focus request waits for the composer to mount. */
const FOCUS_MAX_FRAMES = 10;

/** One dock panel: one `ChatArea`, identified by its panel params. */
export function ChatPanel(props: IDockviewPanelProps<DockPanelParams>) {
  const panelId = props.api.id;
  const params = useMemo(() => decodeDockPanelParams(props.params), [props.params]);
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(props.api.isVisible);
  useEffect(() => {
    setVisible(props.api.isVisible);
    const sub = props.api.onDidVisibilityChange((e) => setVisible(e.isVisible));
    return () => sub.dispose();
  }, [props.api]);

  // Focus is asked for before the panel exists; take it once the composer is in the DOM,
  // retrying for a few frames in case the composer renders late.
  useEffect(() => {
    let frame = 0;
    let tries = 0;
    const attempt = (): void => {
      const root = rootRef.current;
      if (root !== null && focusComposerIn(root)) {
        takeFocusRequest(panelId);
        return;
      }
      tries += 1;
      if (tries < FOCUS_MAX_FRAMES) frame = requestAnimationFrame(attempt);
      else takeFocusRequest(panelId);
    };
    if (hasFocusRequest(panelId)) frame = requestAnimationFrame(attempt);
    return () => cancelAnimationFrame(frame);
  }, [panelId]);

  const reviewOpen =
    params?.kind === "thread" && params.reviewOpen === true && !isGeneralProjectId(params.projectId);
  // The layout autosaves panel params, so the pane's state survives a restart.
  const onToggle = useCallback(() => {
    if (params?.kind !== "thread") return;
    props.api.updateParameters({ ...params, reviewOpen: !reviewOpen });
  }, [props.api, params, reviewOpen]);
  const review = useMemo<ReviewToggle | null>(
    () => (params?.kind === "thread" ? { open: reviewOpen, onToggle } : null),
    [params?.kind, reviewOpen, onToggle],
  );

  // Per tab, in the params like the review's state: the composer folded into its floating button.
  const composerHidden =
    (params?.kind === "draft" || params?.kind === "thread") && params.composerHidden === true;
  const onComposerHidden = useCallback((hidden: boolean) => setComposerHidden(panelId, hidden), [panelId]);

  const { Pane: ReviewPane, failed: reviewLoadFailed, retry: retryReviewLoad } = useReviewPane(reviewOpen);
  // Below 720 px the review covers the conversation: nothing under it takes focus.
  const narrow = useNarrowerThan(rootRef, REVIEW_SIDE_MIN_PX, reviewOpen);
  const covered = reviewOpen && narrow;

  // Terminal, Usage and Board panels have their own components; nothing to draw here (this
  // only narrows the params union: a restore never mounts a board panel with this component).
  if (
    params === null ||
    params.kind === "terminal" ||
    params.kind === "usage" ||
    params.kind === "scheduled" ||
    params.kind === "from-terminal" ||
    params.kind === "docs" ||
    params.kind === "prs" ||
    params.kind === "skills" ||
    params.kind === "plugins" ||
    params.kind === "artifacts" ||
    params.kind === "board" ||
    params.kind === "scm" ||
    params.kind === "settings" ||
    params.kind === "account-terminal"
  ) {
    return null;
  }
  const threadId = params.kind === "thread" ? params.threadId : undefined;
  // The draft becomes the thread in place (a remount, by `key`): a failed first send reaches
  // the thread's composer through the store. The panel stays mounted from open to close, also
  // while hidden or dragged, so its composer keeps its own unsent text and attachments.
  const onThreadStarted = (id: string): void => claimThread(id, panelId);
  const onThreadCreated = (id: string, createdProjectId: string): void => convertDraft(panelId, id, createdProjectId);
  return (
    <div
      ref={rootRef}
      data-testid="chat-panel"
      data-panel-id={panelId}
      data-panel-kind={params.kind}
      data-project-id={params.projectId ?? undefined}
      data-thread-id={threadId}
      className="@container/dock relative flex h-full min-h-0 flex-row bg-bg"
    >
      <div
        data-testid="chat-column"
        inert={covered}
        className="@container/panel flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <ChatArea
          key={threadId ?? panelId}
          panelId={panelId}
          params={params}
          onThreadStarted={onThreadStarted}
          onThreadCreated={onThreadCreated}
          visible={visible}
          review={review}
          composerHidden={composerHidden}
          onComposerHidden={onComposerHidden}
        />
      </div>
      {reviewOpen && threadId !== undefined && params.projectId !== null && !isGeneralProjectId(params.projectId) ? (
        <div data-testid="review-column" className={REVIEW_COLUMN_CLASS}>
          {ReviewPane !== null ? (
            <ReviewPane
              key={threadId}
              threadId={threadId}
              projectId={params.projectId}
              visible={visible}
              onClose={onToggle}
            />
          ) : reviewLoadFailed ? (
            <div
              data-testid="review-load-failed"
              role="alert"
              className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-[13px] text-text-muted"
            >
              <span>Could not load the review</span>
              <div className="flex gap-2">
                <button
                  type="button"
                  data-testid="review-load-retry"
                  onClick={retryReviewLoad}
                  className="h-7 rounded-md bg-surface-2 px-3 text-[12px] text-text hover:bg-surface"
                >
                  Retry
                </button>
                <button
                  type="button"
                  onClick={onToggle}
                  className="h-7 rounded-md border border-border px-3 text-[12px] text-text hover:bg-surface"
                >
                  Close
                </button>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
