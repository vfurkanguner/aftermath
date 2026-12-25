import { accountLabel, isGeneralProject, MOVE_COPY, PINNED_FILES_MAX, type Thread, validPinnedFile } from "@aftermath/contracts";
import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Combobox } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";
import { useAccounts } from "@/data/accounts";
import { useProjectHead } from "@/data/project-head";
import {
  moveThreadToProject,
  rename,
  setThreadArchived,
  setThreadPinnedFiles,
  useAgents,
  useThreadMeta,
  useWorkspace,
} from "@/data/store";
import { useThreadSnapshot } from "@/data/use-thread";
import { setThreadPanelsProject } from "@/dock/dock-store";
import { cn } from "@/lib/utils";
import { isRemoteWindow, remoteHost } from "@/remote/remote-config";
import { openInEditorLater } from "@/side/editor/open-later";
import { openCardTarget } from "@/spotlight/openers";
import { formatCost, formatCostExact, formatTokens, formatTokensExact } from "@/usage/format";
import { modelLabelOf } from "./composer-controls";
import { turnLabel, usageRows } from "./chat-details-rows";

/*
 * The chat's details (UI v3 P8d), opened from the header's info button: what the chat runs on
 * (agent and model, account, machine, worktree and branch), its card, its usage turn by turn, when
 * it was made and last active, its pinned files, and the actions Rename, Move to project and
 * Archive. A column at the chat's right edge, under the header; Esc or × closes it.
 */

const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const formatWhen = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : when.format(d);
};

function Row({ label, testId, children }: { label: string; testId: string; children: ReactNode }) {
  return (
    <div data-testid={testId} className="flex min-h-7 items-start gap-3 py-1 text-ui-sm">
      <span className="w-20 shrink-0 pt-0.5 text-ui-xs text-s3-muted">{label}</span>
      <span className="min-w-0 flex-1 text-text">{children}</span>
    </div>
  );
}

function Section({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) {
  return (
    <section data-testid={testId} className="flex flex-col gap-1 border-t border-sidebar-line px-4 py-3">
      <h3 className="m-0 mb-1 text-ui-xs font-semibold text-s3-muted">{title}</h3>
      {children}
    </section>
  );
}

const ACTION_CLASS =
  "inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md bg-s3-fill px-2.5 text-ui-sm text-text hover:bg-s3-fill-2 disabled:opacity-50";
const INPUT_CLASS =
  "h-7 min-w-0 flex-1 rounded-md bg-transparent px-2 text-ui-sm text-text shadow-hairline outline-none placeholder:text-s3-muted focus-visible:ring-1 focus-visible:ring-text-muted";

function RenameRow({ thread }: { thread: Thread }) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(thread.title);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!editing) setTitle(thread.title);
  }, [thread.title, editing]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    const r = await rename(thread.id, title);
    setBusy(false);
    if (r === "ok") {
      setEditing(false);
      setError(null);
    } else setError(r === "invalid" ? "A title needs 1 to 120 characters." : "Could not rename the thread.");
  };
  if (!editing) {
    return (
      <div className="flex items-start gap-2">
        <h2 data-testid="chat-details-title" className="m-0 min-w-0 flex-1 text-ui-dialog font-bold break-words text-text">
          {thread.title}
        </h2>
        <button type="button" data-testid="chat-details-rename" className={ACTION_CLASS} onClick={() => setEditing(true)}>
          <Icon name="rename" size="sm" aria-hidden="true" />
          Rename
        </button>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-1.5" onSubmit={(e) => void save(e)}>
      <div className="flex gap-1.5">
        <input
          data-testid="chat-details-rename-input"
          aria-label="Thread title"
          // A rename opened on purpose takes the typing at once.
          // oxlint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              setEditing(false);
            }
          }}
          className={INPUT_CLASS}
        />
        <button type="submit" data-testid="chat-details-rename-save" disabled={busy} className={ACTION_CLASS}>
          Save
        </button>
      </div>
      {error !== null ? (
        <span role="alert" className="text-ui-xs text-danger-text">
          {error}
        </span>
      ) : null}
    </form>
  );
}

function PinnedFiles({ thread }: { thread: Thread }) {
  const pinned = thread.pinnedFiles ?? [];
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const save = async (next: ReadonlyArray<string>): Promise<boolean> => {
    const r = await setThreadPinnedFiles(thread.id, next);
    setError(r.ok ? null : r.message);
    return r.ok;
  };
  const add = async (e: FormEvent) => {
    e.preventDefault();
    const clean = validPinnedFile(path);
    if (clean === null) {
      setError("Write a path inside this thread's folder, like src/app.ts.");
      return;
    }
    if (pinned.includes(clean)) {
      setPath("");
      return;
    }
    if (await save([...pinned, clean])) setPath("");
  };
  return (
    <Section title="Pinned files" testId="chat-details-pinned">
      {pinned.length === 0 ? <p className="m-0 text-ui-sm text-s3-muted">No pinned files.</p> : null}
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {pinned.map((p) => (
          <li key={p} data-testid="chat-details-pinned-file" className="group flex items-center gap-1.5 rounded-md hover:bg-s3-fill">
            <button
              type="button"
              title={`Open ${p}`}
              onClick={() => openInEditorLater({ threadId: thread.id, path: p, line: null })}
              className="flex h-7 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-left"
            >
              <Icon name="file" size="sm" className="shrink-0 text-s3-muted" aria-hidden="true" />
              <span className="min-w-0 truncate font-mono text-ui-xs text-text">{p}</span>
            </button>
            <button
              type="button"
              data-testid="chat-details-unpin"
              aria-label={`Unpin ${p}`}
              onClick={() => void save(pinned.filter((x) => x !== p))}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-s3-muted hover:bg-s3-fill-2 hover:text-text"
            >
              <Icon name="unpin" size="sm" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      {pinned.length < PINNED_FILES_MAX ? (
        <form className="mt-1 flex gap-1.5" onSubmit={(e) => void add(e)}>
          <input
            data-testid="chat-details-pin-input"
            aria-label="File to pin"
            placeholder="Pin a file, like src/app.ts"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            className={INPUT_CLASS}
          />
          <button type="submit" data-testid="chat-details-pin-add" disabled={path.trim() === ""} className={ACTION_CLASS}>
            <Icon name="pin" size="sm" aria-hidden="true" />
            Pin
          </button>
        </form>
      ) : null}
      {error !== null ? (
        <span role="alert" className="text-ui-xs text-danger-text">
          {error}
        </span>
      ) : null}
    </Section>
  );
}

const NO_PROJECT_TARGET = "\u0000no-project";

function Actions({ thread }: { thread: Thread }) {
  const workspace = useWorkspace();
  const allProjects = (workspace?.projects ?? []).map((p) => p.project);
  const currentProject = allProjects.find((p) => p.id === thread.projectId);
  const isGeneral = isGeneralProject(currentProject);
  const realOthers = allProjects.filter((p) => !isGeneralProject(p) && p.id !== thread.projectId);
  const moveOptions = [
    ...(isGeneral
      ? []
      : [
          {
            value: NO_PROJECT_TARGET,
            label: "No project",
            description: "Move to daily threads",
            keywords: ["general", "daily", "none"],
            icon: "chat" as const,
            testId: "chat-details-move-none",
          },
        ]),
    ...realOthers.map((p) => ({
      value: p.id,
      label: p.name,
      description: p.path,
      keywords: [p.path],
      icon: "folder" as const,
      testId: "chat-details-move-option",
      data: { "data-project-id": p.id },
    })),
  ];
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const archived = thread.archivedAt !== undefined;
  const move = async () => {
    if (target === "") return;
    setBusy(true);
    const r = await moveThreadToProject(thread.id, target === NO_PROJECT_TARGET ? null : target);
    setBusy(false);
    if (r.ok) {
      setError(null);
      setTarget("");
      setThreadPanelsProject(thread.id, r.thread.projectId);
    } else setError(r.message);
  };
  const archive = async () => {
    setBusy(true);
    const r = await setThreadArchived(thread.id, !archived);
    setBusy(false);
    setError(r.ok ? null : r.message);
  };
  return (
    <Section title="Actions" testId="chat-details-actions">
      <div className="flex gap-1.5">
        <Combobox
          data-testid="chat-details-move-project"
          aria-label="Move to project"
          size="sm"
          className="min-w-0 flex-1"
          placeholder={moveOptions.length === 0 ? "No other project" : "Move to project…"}
          searchPlaceholder="Search projects…"
          emptyText="No projects match"
          icon="folder"
          disabled={moveOptions.length === 0 || busy}
          options={moveOptions}
          value={target === "" ? null : target}
          onValueChange={setTarget}
        />
        <button type="button" data-testid="chat-details-move" disabled={target === "" || busy} className={ACTION_CLASS} onClick={() => void move()}>
          <Icon name="move" size="sm" aria-hidden="true" />
          Move
        </button>
      </div>
      <button
        type="button"
        data-testid="chat-details-archive"
        disabled={busy}
        className={cn(ACTION_CLASS, "mt-1 self-start")}
        onClick={() => void archive()}
      >
        <Icon name="archive" size="sm" aria-hidden="true" />
        {archived ? "Unarchive" : "Archive"}
      </button>
      {archived ? (
        <p data-testid="chat-details-archived" className="m-0 text-ui-xs text-s3-muted">
          {`Archived ${formatWhen(thread.archivedAt ?? "")}. It is out of the sidebar until you unarchive it.`}
        </p>
      ) : null}
      {error !== null ? (
        <span data-testid="chat-details-error" role="alert" className="text-ui-xs text-danger-text">
          {error}
        </span>
      ) : null}
    </Section>
  );
}

function UsageByTurn({ thread }: { thread: Thread }) {
  const view = useThreadSnapshot(thread.id);
  const rows = usageRows(view.turns);
  const total = thread.usage;
  return (
    <Section title="Usage" testId="chat-details-usage">
      {total !== undefined && total.turns > 0 ? (
        <p
          data-testid="chat-details-usage-total"
          title={`${formatTokensExact(total.inputTokens + total.outputTokens)} tokens (${formatTokensExact(total.inputTokens)} in, ${formatTokensExact(total.outputTokens)} out) · ${total.costUsd === null ? "cost unknown" : `${formatCostExact(total.costUsd)}${total.unknownCostTurns > 0 ? " or more" : ""}`}`}
          className="m-0 font-mono text-ui-xs text-text tabular-nums">
          {`${formatTokens(total.inputTokens + total.outputTokens)} tokens · ${formatCost(total.costUsd, total.unknownCostTurns > 0)} · ${total.turns} ${total.turns === 1 ? "turn" : "turns"}`}
        </p>
      ) : (
        <p className="m-0 text-ui-sm text-s3-muted">No usage yet.</p>
      )}
      {rows.length > 0 ? (
        <ol className="m-0 mt-1 flex list-none flex-col p-0">
          {rows.map(({ turn, index }) => {
            const u = turn.usage;
            if (u === null) return null;
            const tokens = u.inputTokens + u.outputTokens;
            return (
              <li
                key={turn.turnId}
                data-testid="chat-details-turn-usage"
                title={`${formatTokensExact(tokens)} tokens · ${formatCostExact(u.costUsd)}`}
                className="flex h-6 items-center gap-2 text-ui-xs"
              >
                <span className="min-w-0 flex-1 truncate text-text">{turnLabel(turn, index)}</span>
                <span className="shrink-0 font-mono text-s3-muted tabular-nums">{`${formatTokens(tokens)} · ${formatCost(u.costUsd, u.costPartial)}`}</span>
              </li>
            );
          })}
        </ol>
      ) : null}
    </Section>
  );
}

export function ChatDetails({ threadId, onClose }: { threadId: string; onClose: () => void }) {
  const thread = useThreadMeta(threadId);
  const agents = useAgents();
  const accounts = useAccounts();
  const head = useProjectHead(thread?.projectId ?? "", thread?.worktree === undefined ? null : threadId, `${threadId}:${thread?.status ?? ""}`);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  if (thread === undefined) return null;
  const agent = agents.find((a) => a.id === thread.agent);
  const account = accounts?.find((a) => a.id === thread.accountId);
  const machine = isRemoteWindow() ? (remoteHost()?.hostName ?? "") : MOVE_COPY.picker.thisMac;
  const branch = head?.state === "branch" ? head.name : head?.state === "detached" ? `detached @${head.sha}` : null;
  return (
    <aside
      data-testid="chat-details"
      aria-label="Thread details"
      className="absolute top-12 right-0 bottom-0 z-30 flex w-80 max-w-full flex-col overflow-y-auto border-l border-sidebar-line bg-surface"
    >
      <div className="flex items-center gap-2 px-4 pt-3 pb-2">
        <span className="flex-1 text-ui-xs font-semibold text-s3-muted">Thread details</span>
        <button
          type="button"
          data-testid="chat-details-close"
          aria-label="Close thread details"
          onClick={onClose}
          className="flex size-7 items-center justify-center rounded-md text-s3-muted hover:bg-s3-fill hover:text-text"
        >
          <Icon name="close" size="sm" aria-hidden="true" />
        </button>
      </div>
      <div className="px-4 pb-3">
        <RenameRow thread={thread} />
      </div>
      <Section title="Runs on">
        <Row label="Agent" testId="chat-details-agent">
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AgentMark kind={thread.agent} className="size-4 [&_svg]:size-3" />
            <span className="truncate">{`${agent?.label ?? thread.agent} · ${modelLabelOf(agent, thread.model)}`}</span>
          </span>
        </Row>
        <Row label="Account" testId="chat-details-account">
          {account === undefined ? thread.accountId : accountLabel(account)}
        </Row>
        <Row label="Machine" testId="chat-details-machine">
          {machine}
        </Row>
        <Row label={thread.worktree === undefined ? "Branch" : "Worktree"} testId="chat-details-branch">
          {branch === null && thread.worktree === undefined ? (
            <span className="text-s3-muted">Not a git repository</span>
          ) : (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <Icon name="branch" size="sm" className="shrink-0 text-s3-muted" aria-hidden="true" />
              <span className="truncate font-mono text-ui-xs">{thread.worktree?.branch ?? branch}</span>
              {thread.worktree !== undefined ? <span className="shrink-0 text-ui-xs text-s3-muted">own worktree</span> : null}
            </span>
          )}
        </Row>
        <Row label="Card" testId="chat-details-card">
          {thread.card === undefined ? (
            <span className="text-s3-muted">No linked card</span>
          ) : (
            <button
              type="button"
              data-testid="chat-details-open-card"
              onClick={() => thread.card !== undefined && openCardTarget(thread.card.id, thread.projectId)}
              className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-left hover:underline"
            >
              {thread.card.key !== undefined ? <span className="shrink-0 font-mono text-ui-xs text-s3-muted">{thread.card.key}</span> : null}
              <span className="truncate">{thread.card.title}</span>
            </button>
          )}
        </Row>
      </Section>
      <UsageByTurn thread={thread} />
      <Section title="Dates" testId="chat-details-dates">
        <Row label="Created" testId="chat-details-created">
          <time dateTime={thread.createdAt}>{formatWhen(thread.createdAt)}</time>
        </Row>
        <Row label="Updated" testId="chat-details-updated">
          <time dateTime={thread.updatedAt}>{formatWhen(thread.updatedAt)}</time>
        </Row>
      </Section>
      <PinnedFiles thread={thread} />
      <Actions thread={thread} />
    </aside>
  );
}
