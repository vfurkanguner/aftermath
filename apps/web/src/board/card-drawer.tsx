import {
  accountLabel,
  type AgentInfo,
  type AttachmentRef,
  type BoardCard,
  CARD_DESCRIPTION_MAX_BYTES,
  CARD_IMAGES_MAX,
  CARD_RUNS_SHOWN,
  CARD_TITLE_MAX,
  type CardDetail,
  type CardActivity,
  type CardRunSummary,
  type CardWorktree,
  type PermissionMode,
  LET_RULE_FILES_THROUGH_COPY,
  RETRY_REVIEW_COPY,
  mediaKindOf,
} from "@aftermath/contracts";
import { ImagePlus, X } from "lucide-react";
import { type ChangeEvent, type KeyboardEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { IMAGE_ACCEPT, uploadAttachment } from "@/chat/attachments";
import { DiffCounts, MODE_LABEL } from "@/chat/chat-header";
import { RichMarkdown } from "@/markdown/rich-markdown";
import { TextOnlyImage } from "@/media/agent-media";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  actionErrorCopy,
  isTerminalOpen,
  markDrawerMounted,
  openCardThread,
  resumeCard,
  stopCard,
  useBoardCard,
} from "@/data/board";
import { useAccounts } from "@/data/accounts";
import { call } from "@/data/connection";
import { useDiffSummary } from "@/data/diff";
import { useAgents, useThreadMeta } from "@/data/store";
import { useMediaGrant } from "@/media/grants";
import { closeChatTerminals } from "@/side/side-terminal-relief";
import { cn } from "@/lib/utils";
import { CardReview } from "./card-review";
import { CardTests } from "./card-tests";
import { ConfirmDialog } from "./confirm-dialog";
import { DependsOnField } from "./depends-on";
import { activityShown, runsError } from "./drawer-errors";

/** Title and description edits are saved this long after the last keystroke (and on blur and close). */
const SAVE_DEBOUNCE_MS = 400;
const SHORT_SHA = 7;
const LOCKED = "Locked after the first run";
const ACCOUNT_LOCKED = "Locked: the card's chat has started";
const REMOVED_ACCOUNT = "Removed account";
/** A Test card's Resume: the test is requested again (ruling K-R4: behind the move's undo window). */
const RUN_TESTS_AGAIN = "Run tests again";
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const MODES: readonly PermissionMode[] = ["auto", "ask"];
/** A description's images render as text, never as an `<img>`: a card never loads a URL it names. */
const DESCRIPTION_COMPONENTS = { img: TextOnlyImage };
const COPY = {
  titleRequired: "A title is required.",
  descriptionTooLarge: "The description is too long.",
  imagesFull: `Up to ${CARD_IMAGES_MAX} images per card.`,
  notImage: "Only images can be added to a card (PNG, JPEG, GIF, WebP).",
  dirty: "The project had uncommitted changes; this worktree started from the last commit without them.",
  missing: "Worktree folder is missing",
  branchMissing: "The card's branch is gone, so its worktree cannot be recreated.",
  removed: "The worktree was removed. The branch is kept.",
  removing: "Removing the worktree…",
  alreadyRemoving: "The worktree is already being removed. Wait for it to finish.",
  removalFailed:
    "Removing the worktree did not finish, so it may be half-deleted. No agent runs there until you retry the removal or recreate it.",
  removalStopped: "The removal did not finish. The worktree may be half-deleted: retry the removal or recreate it.",
  edited: "Edits will be sent when the card next runs.",
  removeTitle: "Remove the worktree folder?",
  removeDirty: "The worktree has uncommitted or untracked changes. Removing it deletes them.",
  removeLocked: "The worktree is locked, so it was not removed.",
  deleteBranch: "Also delete the branch (only if merged)",
  branchKeptUnmerged: "Branch kept: it has unmerged commits.",
  branchKeptCheckedOut: "Branch kept: it is checked out elsewhere.",
  branchDeleted: "Worktree and branch removed.",
  worktreeRemoved: "Worktree removed.",
  closeTerminals: "Close terminals",
  deleteTitle: "Delete this card?",
  deleteText:
    "The card is deleted. Its thread and worktree are kept; remove the worktree later from the board's Orphaned worktrees list.",
} as const;

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).length;
const basename = (path: string): string =>
  path
    .split(/[\\/]/)
    .filter((p) => p !== "")
    .pop() ?? path;

const RELATIVE_UNITS: readonly [number, string][] = [
  [86_400_000, "d"],
  [3_600_000, "h"],
  [60_000, "min"],
];
/** `just now`, `5 min ago`, `2 h ago`, `3 d ago`. */
const relativeTime = (iso: string | null, now: number): string => {
  if (iso === null) return "";
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "just now";
  for (const [unit, label] of RELATIVE_UNITS) {
    if (ms >= unit) return `${Math.floor(ms / unit)} ${label} ago`;
  }
  return "just now";
};

// ---------------------------------------------------------------------------------------------
// Images: phase 3's upload path (`uploadAttachment`), then `AddCardImage`.

const Thumbnail = memo(function Thumbnail({
  image,
  onRemove,
  disabled,
}: {
  image: AttachmentRef;
  onRemove: (id: string) => void;
  disabled: boolean;
}) {
  const grant = useMediaGrant({ kind: "attachment", attachmentId: image.id });
  return (
    <div data-testid="drawer-image" data-attachment-id={image.id} className="relative size-20 shrink-0">
      {grant.state === "ready" ? (
        <img
          src={grant.src}
          alt={image.name}
          data-testid="drawer-image-img"
          className="size-20 rounded-md border border-border object-cover"
        />
      ) : (
        <div className="flex size-20 items-center justify-center rounded-md border border-border bg-surface-2 text-[11px] text-text-muted">
          {grant.state === "loading" ? "" : "Unavailable"}
        </div>
      )}
      <button
        type="button"
        data-testid="drawer-image-remove"
        aria-label={`Remove ${image.name}`}
        disabled={disabled}
        onClick={() => onRemove(image.id)}
        className="absolute -top-2 -right-2 flex size-6 items-center justify-center rounded-full border border-border bg-surface-2 text-text-muted hover:text-text disabled:opacity-50"
      >
        <X className="size-3" aria-hidden="true" />
      </button>
    </div>
  );
});

// ---------------------------------------------------------------------------------------------

function DrawerDiffStat({ threadId, projectId }: { threadId: string; projectId: string }) {
  const worktree = useThreadMeta(threadId)?.worktree !== undefined;
  const { summary, stale } = useDiffSummary(threadId, projectId, worktree);
  if (summary === null || summary.state !== "ok") return null;
  const { totals } = summary;
  return (
    <span
      data-testid="drawer-diff-stat"
      data-stale={stale ? "true" : "false"}
      title={`${totals.files} changed files`}
      className={cn("text-[12px]", stale && "opacity-50")}
    >
      <DiffCounts
        additions={totals.additions}
        deletions={totals.deletions}
        approximate={totals.approximate}
        muted={totals.files === 0}
      />
    </span>
  );
}

function WorktreeSection({
  card,
  worktree,
  projectId,
  onDetail,
}: {
  card: BoardCard;
  worktree: CardWorktree;
  projectId: string;
  onDetail: (d: CardDetail) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A recreate refused while the card's chat has a terminal open: "Close terminals" retries it. */
  const [terminalBlocked, setTerminalBlocked] = useState(false);
  const sha = worktree.baseSha.slice(0, SHORT_SHA);
  const recreate = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    setTerminalBlocked(false);
    const r = await call((c) => c.RecreateWorktree({ cardId: card.id }));
    setBusy(false);
    if (r.ok) onDetail(r.value);
    else {
      setError(actionErrorCopy(r.error));
      setTerminalBlocked(isTerminalOpen(r.error) && card.threadId !== null);
    }
  };
  const closeAndRecreate = async (): Promise<void> => {
    if (card.threadId === null) return;
    setBusy(true);
    await closeChatTerminals(card.threadId);
    await recreate();
  };
  return (
    <section data-testid="drawer-worktree" data-state={worktree.state} className="flex flex-col gap-1.5">
      <h4 className="text-xs font-medium text-text-muted">Worktree</h4>
      <div className="flex items-center gap-2 text-[12px]">
        <span data-testid="drawer-branch" className="truncate font-mono text-text">
          {worktree.branch}
        </span>
        {card.threadId !== null && worktree.state === "active" ? (
          <DrawerDiffStat threadId={card.threadId} projectId={projectId} />
        ) : null}
      </div>
      <div data-testid="drawer-worktree-folder" className="truncate font-mono text-[12px] text-text-muted">
        {basename(worktree.path)}
      </div>
      <div data-testid="drawer-base" className="text-[12px] text-text-muted">
        {`Based on ${worktree.baseRef ?? sha} @${sha}`}
      </div>
      {worktree.baseDirty ? (
        <p data-testid="drawer-dirty-warning" className="text-[12px] text-text-muted">
          {COPY.dirty}
        </p>
      ) : null}
      {worktree.state === "missing" ? (
        <div data-testid="drawer-worktree-missing" className="flex items-center gap-2 text-[12px] text-text-muted">
          <span>{COPY.missing}</span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-recreate"
            disabled={busy}
            onClick={recreate}
          >
            Recreate worktree
          </Button>
        </div>
      ) : worktree.state === "branch-missing" ? (
        <p data-testid="drawer-branch-missing" className="text-[12px] text-text-muted">
          {COPY.branchMissing}
        </p>
      ) : worktree.state === "removing" ? (
        <p data-testid="drawer-worktree-removing" role="status" className="text-[12px] text-text-muted">
          {COPY.removing}
        </p>
      ) : worktree.state === "removed" ? (
        <p data-testid="drawer-worktree-removed" className="text-[12px] text-text-muted">
          {COPY.removed}
        </p>
      ) : worktree.state === "removal-failed" ? (
        <div data-testid="drawer-removal-failed" className="flex flex-col gap-1.5 text-[12px] text-text-muted">
          <span>{COPY.removalFailed}</span>
          <span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="drawer-recreate"
              disabled={busy}
              onClick={recreate}
            >
              Recreate worktree
            </Button>
          </span>
        </div>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-[12px] text-danger">
          {error}
        </p>
      ) : null}
      {terminalBlocked ? (
        <span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="drawer-close-terminals"
            disabled={busy}
            onClick={() => void closeAndRecreate()}
          >
            {COPY.closeTerminals}
          </Button>
        </span>
      ) : null}
    </section>
  );
}

/**
 * What agents did to the card with the board tools, and what remote accounts did to it (remote-access
 * Task 11), oldest first; each line names who, as the server wrote it.
 */
function ActivitySection({ activity }: { activity: readonly CardActivity[] }) {
  const now = useMemo(() => Date.now(), [activity]);
  if (activity.length === 0) return null;
  return (
    <section data-testid="drawer-activity" className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-text-muted">Activity</h4>
      <ol className="flex flex-col gap-0.5">
        {activity.map((line, i) => (
          <li key={`${line.at}-${i}`} className="flex gap-2 text-[12px] text-text-muted">
            <span
              data-testid="drawer-activity-line"
              data-actor-account={line.actor?.accountId}
              className="min-w-0 flex-1 break-words text-text"
            >
              {line.text}
            </span>
            <span className="shrink-0 tabular-nums">{relativeTime(line.at, now)}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** C1 unattended §7: the note the card's runs keep (`board_set_progress`); nothing when none. */
function ProgressSection({ progress }: { progress: string | null }) {
  if (progress === null || progress.trim() === "") return null;
  return (
    <section data-testid="drawer-progress" className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-text-muted">Progress note</h4>
      <p data-testid="drawer-progress-text" className="text-[12px] whitespace-pre-wrap text-text">
        {progress}
      </p>
    </section>
  );
}

function RunsSection({ runs, lastError }: { runs: readonly CardRunSummary[]; lastError: string | null }) {
  // Relative times as of the latest read: every snapshot change re-reads the card.
  const now = useMemo(() => Date.now(), [runs]);
  if (runs.length === 0 && lastError === null) return null;
  return (
    <section data-testid="drawer-runs" className="flex flex-col gap-1">
      <h4 className="text-xs font-medium text-text-muted">Runs</h4>
      {lastError !== null ? (
        <p data-testid="drawer-last-error" className="text-[12px] whitespace-pre-wrap text-danger">
          {lastError}
        </p>
      ) : null}
      <ol className="flex flex-col gap-0.5">
        {runs.slice(0, CARD_RUNS_SHOWN).map((run) => (
          <li
            key={run.id}
            data-testid="drawer-run"
            data-kind={run.kind}
            data-state={run.state}
            className="text-[12px] text-text-muted"
          >
            {`${run.kind} · ${run.state} · ${relativeTime(run.endedAt ?? run.startedAt ?? run.requestedAt, now)}`}
          </li>
        ))}
      </ol>
    </section>
  );
}

function AgentFields({
  card,
  agents,
  onChange,
}: {
  card: BoardCard;
  agents: readonly AgentInfo[];
  onChange: (patch: {
    agent?: AgentInfo["id"];
    model?: string;
    permissionMode?: PermissionMode;
    accountId?: string;
  }) => void;
}) {
  const locked = card.threadId !== null;
  const accounts = useAccounts();
  const ofKind = (accounts ?? []).filter((a) => a.kind === card.agent);
  const agent = agents.find((a) => a.id === card.agent);
  const models = agent?.models ?? [];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <span title={locked ? LOCKED : undefined} className="min-w-0 flex-1">
          <Select
            value={card.agent}
            disabled={locked}
            onValueChange={(v) => {
              const next = agents.find((a) => a.id === v);
              onChange({ agent: v as AgentInfo["id"], model: next?.models[0]?.id ?? card.model });
            }}
          >
            <SelectTrigger data-testid="drawer-agent" aria-label="Agent" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {agents.map((a) => (
                <SelectItem key={a.id} value={a.id}>
                  {a.label}
                </SelectItem>
              ))}
              {agent === undefined ? <SelectItem value={card.agent}>{card.agent}</SelectItem> : null}
            </SelectContent>
          </Select>
        </span>
        <span title={locked ? LOCKED : undefined} className="min-w-0 flex-1">
          <Select value={card.model} disabled={locked} onValueChange={(v) => onChange({ model: v })}>
            <SelectTrigger data-testid="drawer-model" aria-label="Model" size="sm" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {models.map((m) => (
                <SelectItem key={m.id} value={m.id}>
                  {m.label}
                </SelectItem>
              ))}
              {models.some((m) => m.id === card.model) ? null : (
                <SelectItem value={card.model}>{card.model}</SelectItem>
              )}
            </SelectContent>
          </Select>
        </span>
      </div>
      <span title={locked ? ACCOUNT_LOCKED : undefined} className="min-w-0">
        <Select value={card.accountId} disabled={locked} onValueChange={(v) => onChange({ accountId: v })}>
          <SelectTrigger data-testid="card-account" aria-label="Account" size="sm" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ofKind.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {accountLabel(a)}
              </SelectItem>
            ))}
            {ofKind.some((a) => a.id === card.accountId) ? null : (
              <SelectItem value={card.accountId}>{REMOVED_ACCOUNT}</SelectItem>
            )}
          </SelectContent>
        </Select>
      </span>
      {locked ? (
        <p data-testid="card-account-locked" className="-mt-1 text-[11px] text-text-muted">
          {ACCOUNT_LOCKED}
        </p>
      ) : null}
      <div
        data-testid="drawer-mode"
        data-value={card.permissionMode}
        role="radiogroup"
        aria-label="Permission mode"
        className="inline-flex w-fit rounded-md border border-border p-0.5"
      >
        {MODES.map((mode) => (
          <button
            key={mode}
            type="button"
            role="radio"
            aria-checked={card.permissionMode === mode}
            data-testid="drawer-mode-option"
            data-value={mode}
            title={MODE_LABEL[mode]}
            onClick={() => {
              if (card.permissionMode !== mode) onChange({ permissionMode: mode });
            }}
            className={cn(
              "h-6 rounded px-2.5 text-[12px]",
              card.permissionMode === mode ? "bg-surface-2 text-text" : "text-text-muted hover:text-text",
            )}
          >
            {mode}
          </button>
        ))}
      </div>
    </div>
  );
}

interface Pending {
  title?: string;
  description?: string;
}

type RemoveStep = "closed" | "confirm" | "dirty";

/**
 * The card drawer (`card-drawer`): a sheet at the right of the board panel. It reads `GetCard`
 * when it opens and again whenever the card's snapshot `updatedAt` changes. Title and description
 * save through `UpdateCard`, debounced and flushed on blur and on close. Escape closes it; focus
 * stays inside it while it is open and goes back to the card when it closes.
 */
export function CardDrawer({ projectId, cardId, onClose }: { projectId: string; cardId: string; onClose: () => void }) {
  const card = useBoardCard(projectId, cardId);
  const agents = useAgents();
  const rootRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [detail, setDetail] = useState<CardDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pending, setPendingState] = useState<Pending>({});
  const pendingRef = useRef<Pending>({});
  /** The last value of each field sent to the server. */
  const sentRef = useRef<Pending>({});
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [uploading, setUploading] = useState(0);
  const [imageError, setImageError] = useState<string | null>(null);
  const [removeStep, setRemoveStep] = useState<RemoveStep>("closed");
  const [deleteBranch, setDeleteBranch] = useState(false);
  const [removeNote, setRemoveNote] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A removal refused while the card's chat has a terminal open (`force` of that try). */
  const [terminalBlocked, setTerminalBlocked] = useState<{ force: boolean } | null>(null);
  const alive = useRef(true);
  const readSeq = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenCard = useRef(false);
  const dialogOpen = removeStep !== "closed" || deleting;

  useEffect(() => {
    alive.current = true;
    const unmark = markDrawerMounted();
    return () => {
      alive.current = false;
      unmark();
    };
  }, []);

  /** A detail from any call: the newest read or write wins over an older read. */
  const takeDetail = useCallback((d: CardDetail) => {
    if (!alive.current) return;
    readSeq.current += 1;
    setDetail(d);
  }, []);

  // Read on open and whenever the card's snapshot says it changed (its row, or its worktree's
  // state: a removal starting or ending does not touch the card row).
  const updatedAt = card?.updatedAt;
  const worktreeState = card?.worktree;
  useEffect(() => {
    readSeq.current += 1;
    const seq = readSeq.current;
    void call((c) => c.GetCard({ cardId })).then((r) => {
      if (!alive.current || seq !== readSeq.current) return;
      if (r.ok) {
        setDetail(r.value);
        setLoadError(null);
      } else setLoadError(actionErrorCopy(r.error));
    });
  }, [cardId, updatedAt, worktreeState]);

  // The card was deleted (here or elsewhere): nothing left to show.
  useEffect(() => {
    if (card !== undefined) seenCard.current = true;
    else if (seenCard.current) onClose();
  }, [card, onClose]);

  // Focus the title once open.
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const setPending = useCallback((next: Pending) => {
    pendingRef.current = next;
    setPendingState(next);
  }, []);

  /** Sends what is pending now; an invalid field is kept back with an error. */
  const flush = useCallback(() => {
    if (saveTimer.current !== null) {
      clearTimeout(saveTimer.current);
      saveTimer.current = null;
    }
    const p = pendingRef.current;
    const sent = sentRef.current;
    const patch: { title?: string; description?: string } = {};
    if (p.title !== undefined) {
      const trimmed = p.title.trim();
      if (trimmed.length === 0 || trimmed.length > CARD_TITLE_MAX) {
        if (alive.current) setFieldError(COPY.titleRequired);
      } else if (trimmed !== sent.title) patch.title = trimmed;
    }
    if (p.description !== undefined) {
      if (utf8Bytes(p.description) > CARD_DESCRIPTION_MAX_BYTES) {
        if (alive.current) setFieldError(COPY.descriptionTooLarge);
      } else if (p.description !== sent.description) patch.description = p.description;
    }
    if (patch.title === undefined && patch.description === undefined) return;
    // A flush on blur followed by one on close sends each value once.
    sentRef.current = { ...sent, ...patch };
    void call((c) => c.UpdateCard({ cardId, ...patch })).then((r) => {
      if (!r.ok) {
        // Not saved: the next flush may send it again.
        const now = sentRef.current;
        if (patch.title !== undefined && now.title === patch.title) delete now.title;
        if (patch.description !== undefined && now.description === patch.description) delete now.description;
      }
      if (!alive.current) return;
      if (r.ok) {
        // Only what was sent and not edited again since is settled.
        const now = pendingRef.current;
        const left: Pending = { ...now };
        if (patch.title !== undefined && now.title !== undefined && now.title.trim() === patch.title) delete left.title;
        if (patch.description !== undefined && now.description === patch.description) delete left.description;
        setPending(left);
        setFieldError(null);
        takeDetail(r.value);
      } else setFieldError(actionErrorCopy(r.error));
    });
  }, [cardId, setPending, takeDetail]);

  const edit = useCallback(
    (patch: Pending) => {
      setPending({ ...pendingRef.current, ...patch });
      if (saveTimer.current !== null) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(() => {
        saveTimer.current = null;
        flush();
      }, SAVE_DEBOUNCE_MS);
    },
    [flush, setPending],
  );

  // Closing (or the board going away) saves what was typed.
  useEffect(() => () => flush(), [flush]);

  const close = useCallback(() => {
    flush();
    onClose();
  }, [flush, onClose]);

  const update = useCallback(
    async (patch: {
      agent?: AgentInfo["id"];
      model?: string;
      permissionMode?: PermissionMode;
      accountId?: string;
      dependsOn?: ReadonlyArray<string>;
    }): Promise<boolean> => {
      setActionError(null);
      const r = await call((c) => c.UpdateCard({ cardId, ...patch }));
      if (r.ok) takeDetail(r.value);
      else if (alive.current) setActionError(actionErrorCopy(r.error));
      return r.ok;
    },
    [cardId, takeDetail],
  );

  const images = detail?.images ?? [];
  const room = CARD_IMAGES_MAX - images.length - uploading;

  const onFiles = useCallback(
    async (e: ChangeEvent<HTMLInputElement>) => {
      const files = [...(e.target.files ?? [])];
      e.target.value = "";
      if (files.length === 0) return;
      setImageError(files.length > room ? COPY.imagesFull : null);
      const taken = files.slice(0, Math.max(0, room));
      setUploading((n) => n + taken.length);
      for (const file of taken) {
        if (mediaKindOf(file.type) !== "image") {
          setUploading((n) => n - 1);
          setImageError(COPY.notImage);
          continue;
        }
        const up = await uploadAttachment(file, { dropped: () => !alive.current });
        if (!alive.current) return;
        setUploading((n) => n - 1);
        if (!up.ok) {
          if (!up.dropped) {
            // The card never took it: nothing else will discard it.
            const leftover = up.attachmentId;
            if (leftover !== null) void call((c) => c.DiscardAttachment({ attachmentId: leftover }));
            setImageError(up.error);
          }
          continue;
        }
        const attachmentId = up.ref.id;
        const added = await call((c) => c.AddCardImage({ cardId, attachmentId }));
        if (added.ok) takeDetail(added.value);
        else {
          void call((c) => c.DiscardAttachment({ attachmentId }));
          if (alive.current) setImageError(actionErrorCopy(added.error));
        }
      }
    },
    [cardId, room, takeDetail],
  );

  const removeImage = useCallback(
    async (attachmentId: string) => {
      setImageError(null);
      const r = await call((c) => c.RemoveCardImage({ cardId, attachmentId }));
      if (r.ok) takeDetail(r.value);
      else if (alive.current) setImageError(actionErrorCopy(r.error));
    },
    [cardId, takeDetail],
  );

  const runAction = useCallback(async (fn: () => Promise<boolean>) => {
    setBusy(true);
    await fn();
    if (alive.current) setBusy(false);
  }, []);

  const removeWorktree = useCallback(
    async (force: boolean) => {
      setBusy(true);
      setTerminalBlocked(null);
      const r = await call((c) => c.RemoveWorktree({ cardId, force, deleteBranch }));
      if (!alive.current) return;
      setBusy(false);
      if (!r.ok) {
        setRemoveStep("closed");
        if (isTerminalOpen(r.error)) {
          setActionError(actionErrorCopy(r.error));
          setTerminalBlocked({ force });
          return;
        }
        // The server's row decides the copy: `removal-failed` only when git had started
        // deleting; a refusal before that left the tree intact (and the row as it was).
        const fresh = await call((c) => c.GetCard({ cardId }));
        if (!alive.current) return;
        if (fresh.ok) takeDetail(fresh.value);
        const stopped = fresh.ok && fresh.value.worktree?.state === "removal-failed";
        const removingNow =
          typeof r.error === "object" && r.error !== null && "reason" in r.error && r.error.reason === "removing";
        setActionError(stopped ? COPY.removalStopped : removingNow ? COPY.alreadyRemoving : actionErrorCopy(r.error));
        return;
      }
      const result = r.value;
      if (result.refused === "dirty") {
        setRemoveStep("dirty");
        return;
      }
      setRemoveStep("closed");
      if (result.refused === "locked") setRemoveNote(COPY.removeLocked);
      else if (result.branchKept === "unmerged") setRemoveNote(COPY.branchKeptUnmerged);
      else if (result.branchKept === "checked-out") setRemoveNote(COPY.branchKeptCheckedOut);
      else setRemoveNote(result.branchDeleted ? COPY.branchDeleted : COPY.worktreeRemoved);
      const fresh = await call((c) => c.GetCard({ cardId }));
      if (fresh.ok) takeDetail(fresh.value);
    },
    [cardId, deleteBranch, takeDetail],
  );

  const deleteCard = useCallback(async () => {
    setBusy(true);
    const r = await call((c) => c.DeleteCard({ cardId }));
    if (!alive.current) return;
    setBusy(false);
    setDeleting(false);
    if (r.ok) onClose();
    else setActionError(actionErrorCopy(r.error));
  }, [cardId, onClose]);

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      const root = rootRef.current;
      // Keys from a portaled popup (a select, a dialog) are theirs.
      if (root === null || !(e.target instanceof Node) || !root.contains(e.target) || dialogOpen) return;
      if (e.key === "Escape" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        close();
        return;
      }
      if (e.key === "Tab") {
        const focusables = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
          (el) => el.offsetParent !== null || el === document.activeElement,
        );
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (first === undefined || last === undefined) return;
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    },
    [close, dialogOpen],
  );

  const shown = detail?.card ?? card;
  const title = pending.title ?? shown?.title ?? "";
  const description = pending.description ?? detail?.description ?? "";
  const live = card ?? detail?.card;
  const badge = live?.badge ?? null;
  const worktree = detail?.worktree ?? null;
  // In progress: the agent resumes (a tests-failed card's Resume sends the failure report). Test:
  // "Run tests again" on a card whose test stopped short, errored, or was never run since its
  // e2e set-up. Nowhere else.
  const canResume =
    live?.column === "in_progress" &&
    (badge === "interrupted" ||
      badge === "failed" ||
      badge === "tests-failed" ||
      badge === "test-error" ||
      badge === "rounds-exhausted" ||
      badge === "secret-found");
  // Review: the review run is started again (the server's Resume on a Review card).
  const canRetryReview =
    live?.column === "review" &&
    (badge === "review-error" || badge === "interrupted" || badge === "rounds-exhausted" || badge === "rule-file");
  const canRunTests =
    live?.column === "test" &&
    (badge === null || badge === "interrupted" || badge === "failed" || badge === "test-error");
  // C1 §2: a retry waiting for its time is stopped (cancelled) too.
  const canStop =
    badge === "running" ||
    badge === "needs-approval" ||
    badge === "reviewing" ||
    (badge === "queued" && live?.waitingFor === "retry");
  const retryRemoval = worktree?.state === "removal-failed";
  const canRemoveWorktree = (live?.column === "done" && worktree?.state === "active") || retryRemoval;

  return (
    <div
      ref={rootRef}
      data-testid="card-drawer"
      data-card-id={cardId}
      role="dialog"
      aria-modal="false"
      aria-label="Card details"
      onKeyDown={onKeyDown}
      className="absolute inset-y-0 right-0 z-20 flex w-[min(440px,100%)] flex-col border-l border-border bg-surface"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <span className="text-[12px] text-text-muted">Card</span>
        <button
          type="button"
          data-testid="drawer-close"
          aria-label="Close card"
          onClick={close}
          className="ml-auto flex size-6 items-center justify-center rounded text-text-muted hover:bg-surface-2 hover:text-text"
        >
          <X className="size-4" aria-hidden="true" />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
        {loadError !== null && detail === null ? (
          <p role="alert" className="text-[12px] text-danger">
            {loadError}
          </p>
        ) : null}
        <input
          ref={titleRef}
          data-testid="drawer-title"
          aria-label="Title"
          value={title}
          maxLength={CARD_TITLE_MAX}
          onChange={(e) => edit({ title: e.target.value })}
          onBlur={flush}
          className="w-full rounded-md border border-transparent bg-transparent px-1 py-0.5 text-[15px] font-medium text-text outline-none hover:border-border focus:border-text-muted"
        />
        <section className="flex flex-col gap-1.5">
          <div className="flex items-center">
            <h4 className="text-xs font-medium text-text-muted">Description</h4>
            <button
              type="button"
              data-testid="drawer-description-preview"
              aria-pressed={preview}
              onClick={() => setPreview((p) => !p)}
              className="ml-auto h-6 min-w-6 rounded px-2 text-[12px] text-text-muted hover:bg-surface-2 hover:text-text"
            >
              {preview ? "Edit" : "Preview"}
            </button>
          </div>
          {preview ? (
            <div
              data-testid="drawer-description-rendered"
              className="min-h-24 rounded-md border border-border px-3 py-2 text-[13px]"
            >
              {description.trim() === "" ? (
                <span className="text-text-muted">No description</span>
              ) : (
                <RichMarkdown
                  text={description}
                  scopeId={`card-${cardId}`}
                  streaming={false}
                  variant="card"
                  components={DESCRIPTION_COMPONENTS}
                />
              )}
            </div>
          ) : (
            <Textarea
              data-testid="drawer-description"
              aria-label="Description"
              value={description}
              placeholder="What should the agent do?"
              onChange={(e) => edit({ description: e.target.value })}
              onBlur={flush}
              className="min-h-24 text-[13px]"
            />
          )}
          {fieldError !== null ? (
            <p data-testid="drawer-field-error" role="alert" className="text-[12px] text-danger">
              {fieldError}
            </p>
          ) : null}
          {detail?.editedSinceLastRun === true ? (
            <p data-testid="drawer-edited-note" className="text-[12px] text-text-muted">
              {COPY.edited}
            </p>
          ) : null}
        </section>

        <section data-testid="drawer-images" className="flex flex-col gap-1.5">
          <h4 className="text-xs font-medium text-text-muted">Images</h4>
          <div className="flex flex-wrap gap-2">
            {images.map((image) => (
              <Thumbnail key={image.id} image={image} onRemove={removeImage} disabled={busy} />
            ))}
            {uploading > 0 ? (
              <div className="flex size-20 items-center justify-center rounded-md border border-dashed border-border text-[11px] text-text-muted">
                Uploading…
              </div>
            ) : null}
          </div>
          <div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="drawer-add-image"
              disabled={room <= 0}
              onClick={() => fileRef.current?.click()}
            >
              <ImagePlus aria-hidden="true" />
              Add image
            </Button>
            <input
              ref={fileRef}
              data-testid="drawer-image-input"
              type="file"
              accept={IMAGE_ACCEPT}
              multiple
              hidden
              onChange={(e) => void onFiles(e)}
            />
          </div>
          {imageError !== null ? (
            <p data-testid="drawer-images-error" role="alert" className="text-[12px] text-danger">
              {imageError}
            </p>
          ) : null}
        </section>

        {shown !== undefined ? (
          <section className="flex flex-col gap-1.5">
            <h4 className="text-xs font-medium text-text-muted">Agent</h4>
            <AgentFields card={live ?? shown} agents={agents} onChange={(p) => void update(p)} />
          </section>
        ) : null}

        {live !== undefined ? (
          <DependsOnField
            projectId={projectId}
            cardId={cardId}
            dependsOn={live.dependsOn}
            onChange={(dependsOn) => update({ dependsOn })}
          />
        ) : null}

        {worktree !== null && live !== undefined ? (
          <WorktreeSection card={live} worktree={worktree} projectId={projectId} onDetail={takeDetail} />
        ) : null}

        {detail !== null && detail.review !== null && live !== undefined ? (
          <CardReview card={live} review={detail.review} projectId={projectId} />
        ) : null}

        {detail !== null && live !== undefined ? (
          <CardTests card={live} report={detail.testReport} lastError={detail.lastError} onError={setActionError} />
        ) : null}

        {detail !== null ? <ProgressSection progress={detail.progress} /> : null}

        {detail !== null ? <RunsSection runs={detail.runs} lastError={runsError(detail)} /> : null}

        {detail !== null ? <ActivitySection activity={activityShown(detail, live?.badge)} /> : null}

        {removeNote !== null ? (
          <p data-testid="drawer-remove-note" className="text-[12px] text-text-muted">
            {removeNote}
          </p>
        ) : null}
        {actionError !== null ? (
          <p data-testid="drawer-action-error" role="alert" className="text-[12px] text-danger">
            {actionError}
          </p>
        ) : null}
        {terminalBlocked !== null && live?.threadId != null ? (
          <span>
            <Button
              type="button"
              size="xs"
              variant="outline"
              data-testid="drawer-close-terminals"
              disabled={busy}
              onClick={() => {
                const threadId = live.threadId;
                const retry = terminalBlocked;
                if (threadId === null) return;
                setBusy(true);
                void closeChatTerminals(threadId).then(() => {
                  if (!alive.current) return;
                  setActionError(null);
                  void removeWorktree(retry.force);
                });
              }}
            >
              {COPY.closeTerminals}
            </Button>
          </span>
        ) : null}

        <div data-testid="drawer-actions" className="flex flex-wrap gap-2">
          {live?.threadId != null ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-open-thread"
              onClick={() => {
                if (live.threadId !== null) openCardThread(live.threadId, projectId);
              }}
            >
              Open thread
            </Button>
          ) : null}
          {canResume ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-resume"
              disabled={busy}
              onClick={() => void runAction(() => resumeCard(cardId))}
            >
              Resume
            </Button>
          ) : null}
          {canRetryReview ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-retry-review"
              disabled={busy}
              onClick={() => void runAction(() => resumeCard(cardId))}
            >
              {badge === "rule-file" ? LET_RULE_FILES_THROUGH_COPY : RETRY_REVIEW_COPY}
            </Button>
          ) : null}
          {canRunTests ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-run-tests"
              disabled={busy}
              onClick={() => void runAction(() => resumeCard(cardId))}
            >
              {RUN_TESTS_AGAIN}
            </Button>
          ) : null}
          {canStop ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-stop"
              disabled={busy}
              onClick={() => void runAction(() => stopCard(cardId))}
            >
              Stop
            </Button>
          ) : null}
          {canRemoveWorktree ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="drawer-remove-worktree"
              disabled={busy}
              onClick={() => {
                setDeleteBranch(false);
                setRemoveNote(null);
                setRemoveStep("confirm");
              }}
            >
              {retryRemoval ? "Retry removal" : "Remove worktree"}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="drawer-delete"
            disabled={busy}
            onClick={() => setDeleting(true)}
            className="ml-auto text-danger hover:text-danger"
          >
            Delete card
          </Button>
        </div>
      </div>

      <ConfirmDialog
        open={removeStep === "confirm"}
        title={COPY.removeTitle}
        description={`The branch ${worktree?.branch ?? ""} and its commits are kept.`}
        confirmLabel="Remove"
        busy={busy}
        testId="drawer-remove-dialog"
        onConfirm={() => void removeWorktree(false)}
        onCancel={() => setRemoveStep("closed")}
      >
        <label className="flex items-center gap-2 text-[13px] text-text">
          <input
            type="checkbox"
            data-testid="drawer-delete-branch"
            checked={deleteBranch}
            onChange={(e) => setDeleteBranch(e.target.checked)}
          />
          {COPY.deleteBranch}
        </label>
      </ConfirmDialog>
      <ConfirmDialog
        open={removeStep === "dirty"}
        title={COPY.removeTitle}
        description={COPY.removeDirty}
        confirmLabel="Discard changes and remove"
        danger
        busy={busy}
        testId="drawer-remove-dirty-dialog"
        onConfirm={() => void removeWorktree(true)}
        onCancel={() => setRemoveStep("closed")}
      />
      <ConfirmDialog
        open={deleting}
        title={COPY.deleteTitle}
        description={COPY.deleteText}
        confirmLabel="Delete card"
        danger
        busy={busy}
        testId="drawer-delete-dialog"
        onConfirm={() => void deleteCard()}
        onCancel={() => setDeleting(false)}
      />
    </div>
  );
}
