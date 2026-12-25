import type { ScmConflictSides, ScmConflictState, ScmFileDiffResult, ScmResolution, ScmTarget } from "@aftermath/contracts";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { FileDiffBody } from "@/review/file-diff";
import { FileHead, HeadButton, openProjectFile, PathText } from "./git-diff-head";
import { ASIDE, FILLED, GitNote, SPLIT } from "./git-ui";
import {
  type ConflictBlock,
  type ConflictChoice,
  conflictBlocks,
  conflictCount,
  conflictSides,
  mergeLeftText,
  mergeWords,
  parseConflicts,
  resolveSegments,
} from "./scm-part2-view";
import { errorText } from "./scm-view";
import { type Token, useTokens } from "./use-tokens";

/*
 * The merge screen (the Code tab while a merge, a rebase, a cherry-pick or a revert is stopped on
 * conflicts): the files on the left with how many conflicts each has, the open file on the right
 * with a card per conflict. A card's choice (one side, both, or the owner's own lines) is kept here
 * until the file's last conflict has one; the file is then saved and marked done, and the next open
 * file shows. Nothing is committed before "Finish merge".
 */

type Choices = ReadonlyArray<ConflictChoice | null>;
/** A long stretch without conflicts shows this many lines at each end. */
const CONTEXT = 12;

export function MergeScreen({
  projectId,
  target,
  state,
  message,
  busy,
  readOnly,
  onResolve,
  onAsk,
  askLabel,
  onFinish,
  onCancel,
  onUndo,
}: {
  readonly projectId: string;
  readonly target: ScmTarget;
  readonly state: ScmConflictState;
  /** The page's own note over the files (an agent works here…). */
  readonly message?: ReactNode;
  readonly busy: string | null;
  readonly readOnly: boolean;
  readonly onResolve: (path: string, resolution: ScmResolution) => Promise<boolean>;
  /** Hands the open files to an agent; null when there is none to ask. */
  readonly onAsk: (() => void) | null;
  readonly askLabel: string;
  readonly onFinish: () => void;
  readonly onCancel: () => void;
  /** Takes back the newest step of the Undo list; null when there is none. */
  readonly onUndo: { readonly label: string; readonly run: () => void } | null;
}) {
  const words = mergeWords(state);
  /** Conflicts of a file still without a choice. */
  const waiting = (f: { readonly path: string; readonly conflicts: number }) =>
    Math.max(1, f.conflicts - (choices.get(f.path)?.list ?? []).filter((c) => c !== null && c !== undefined).length);
  const files = useMemo(
    () => [...state.files.map((f) => ({ path: f.path, open: f.conflicts !== 0, conflicts: f.conflicts ?? 1 })), ...(state.done ?? []).map((path) => ({ path, open: false, conflicts: -1 }))],
    [state],
  );
  const left = files.filter((f) => f.open).length;
  const [picked, setPicked] = useState<string | null>(null);
  const shown = files.find((f) => f.path === picked) ?? files.find((f) => f.open) ?? files[0] ?? null;
  // Each file's choices, kept while the owner looks at another file; they belong to the text they were made on.
  const [choices, setChoices] = useState<ReadonlyMap<string, { readonly working: string; readonly list: Choices }>>(new Map());
  const resolve = async (path: string, resolution: ScmResolution) => {
    // The next open file shows once this one is done.
    if (await onResolve(path, resolution)) setPicked(files.find((f) => f.open && f.path !== path)?.path ?? path);
  };
  return (
    <div data-testid="scm-merge" data-operation={state.operation ?? undefined} className={SPLIT}>
      <aside className={ASIDE}>
        <div className="shrink-0 border-b border-sidebar-line px-3.5 pt-4 pb-3">
          <h2 className="truncate text-ui-md font-semibold text-text" title={words.title}>
            {words.title}
          </h2>
          <p data-testid="scm-merge-left" role="status" className="mt-0.75 text-ui-sm text-s3-muted">
            {mergeLeftText(left, files.length)}
          </p>
        </div>
        {message}
        <ul aria-label="Files with conflicts" className="flex min-h-0 flex-1 flex-col overflow-auto py-1.5">
          {files.map((f) => (
            <li key={f.path}>
              <button
                type="button"
                data-testid="scm-conflict-file"
                data-path={f.path}
                data-open={f.open || undefined}
                aria-current={shown?.path === f.path || undefined}
                onClick={() => setPicked(f.path)}
                className="flex h-9 w-full items-center gap-2.5 px-3.5 text-left text-ui-base text-text outline-none hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset aria-[current=true]:bg-s3-fill"
              >
                <Icon name={f.open ? "warning" : "check"} size="sm" className={f.open ? "text-status-warning" : "text-status-success"} />
                <PathText path={f.path} className="flex-1" />
                <span className="shrink-0 text-ui-sm text-s3-muted">{f.open ? `${waiting(f)} ${waiting(f) === 1 ? "conflict" : "conflicts"}` : "Done"}</span>
              </button>
            </li>
          ))}
        </ul>
        <div className="flex shrink-0 flex-col gap-2 border-t border-sidebar-line p-3">
          {left > 0 && onAsk !== null ? (
            <Button type="button" variant="ghost" data-testid="scm-ask-agent" className={cn("h-8.5 w-full rounded-md text-ui-sm", FILLED)} disabled={busy !== null} onClick={onAsk}>
              {busy === "ask-agent" ? <Spinner className="size-icon-sm" /> : <Icon name="ai" size="sm" />}
              {askLabel}
            </Button>
          ) : null}
          {words.finish === null ? null : (
            <Button type="button" variant={left > 0 ? "ghost" : "default"} data-testid="scm-merge-finish" className={cn("h-8.5 w-full rounded-lg text-ui-base font-semibold", left > 0 && FILLED)} disabled={readOnly || left > 0} onClick={onFinish}>
              {busy === "finish" ? <Spinner className="size-icon-sm" /> : null}
              {words.finish}
            </Button>
          )}
          {words.cancel === null ? null : (
            <Button type="button" variant="quiet" data-testid="scm-merge-cancel" className="h-7 w-full text-ui-sm font-normal" disabled={readOnly} onClick={onCancel}>
              {words.cancel}
            </Button>
          )}
        </div>
      </aside>
      {shown === null ? (
        <GitNote>Nothing is left to resolve.</GitNote>
      ) : (
        <main data-testid="scm-conflict-editor" data-path={shown.path} className="flex min-h-80 min-w-0 flex-1 flex-col @2xl:min-h-0">
          {shown.conflicts === -1 ? (
            <DoneFile key={shown.path} projectId={projectId} target={target} path={shown.path} stamp={state} onUndo={onUndo} readOnly={readOnly} />
          ) : (
            <OpenFile
              key={shown.path}
              projectId={projectId}
              target={target}
              path={shown.path}
              state={state}
              readOnly={readOnly}
              saved={choices.get(shown.path)}
              onChoices={(working, list) => setChoices((m) => new Map(m).set(shown.path, { working, list }))}
              onResolve={(r) => resolve(shown.path, r)}
            />
          )}
        </main>
      )}
    </div>
  );
}

const OpenButton = ({ projectId, target, path }: { readonly projectId: string; readonly target: ScmTarget; readonly path: string }) =>
  target.kind === "project" ? <HeadButton icon="fileCode" label="Open file" onClick={() => void openProjectFile(projectId, path)} /> : null;

/** A file that is done: what goes into the commit. */
function DoneFile({
  projectId,
  target,
  path,
  stamp,
  readOnly,
  onUndo,
}: {
  readonly projectId: string;
  readonly target: ScmTarget;
  readonly path: string;
  readonly stamp: ScmConflictState;
  readonly readOnly: boolean;
  readonly onUndo: { readonly label: string; readonly run: () => void } | null;
}) {
  const [diff, setDiff] = useState<ScmFileDiffResult | "none" | null>(null);
  useEffect(() => {
    let alive = true;
    void call((c) => c.ScmFileDiff({ projectId, target, path, side: "staged" })).then((r) => {
      if (alive) setDiff(r.ok ? r.value : "none");
    });
    return () => {
      alive = false;
    };
  }, [projectId, target, path, stamp]);
  return (
    <>
      <FileHead path={path} note={<span className="text-ui-sm text-s3-muted">Done</span>}>
        {onUndo === null || !onUndo.label.includes(path) ? null : <HeadButton icon="undo" label={`Undo: ${onUndo.label}`} data-testid="scm-undo" disabled={readOnly} onClick={onUndo.run} />}
        <OpenButton projectId={projectId} target={target} path={path} />
      </FileHead>
      <div className="min-h-0 flex-1 overflow-auto">
        {diff === null ? <Loading /> : diff === "none" ? <GitNote>This file is the same as on your branch.</GitNote> : <FileDiffBody file={diff.file} diffStyle="unified" signs />}
      </div>
    </>
  );
}

const Loading = () => (
  <div className="flex justify-center p-6 text-s3-muted">
    <Spinner />
  </div>
);

function OpenFile({
  projectId,
  target,
  path,
  state,
  readOnly,
  saved,
  onChoices,
  onResolve,
}: {
  readonly projectId: string;
  readonly target: ScmTarget;
  readonly path: string;
  readonly state: ScmConflictState;
  readonly readOnly: boolean;
  readonly saved: { readonly working: string; readonly list: Choices } | undefined;
  readonly onChoices: (working: string, list: Choices) => void;
  readonly onResolve: (r: ScmResolution) => Promise<void>;
}) {
  const [sides, setSides] = useState<ScmConflictSides | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Read again with every status: Claude, or the owner's editor, may have changed the file.
  useEffect(() => {
    let alive = true;
    void call((c) => c.ScmConflictFile({ projectId, target, path })).then((r) => {
      if (!alive) return;
      if (r.ok) {
        setSides((old) => (old !== null && JSON.stringify(old) === JSON.stringify(r.value) ? old : r.value));
        setError(null);
      } else setError(errorText(r.error));
    });
    return () => {
      alive = false;
    };
  }, [projectId, target, path, state]);

  const working = sides === null || sides.binary || sides.tooLarge ? null : sides.working;
  const segments = useMemo(() => parseConflicts(working ?? ""), [working]);
  const total = conflictCount(segments);
  const choices: Choices = saved !== undefined && saved.working === working ? saved.list : Array.from({ length: total }, () => null);
  const open = choices.filter((c) => c === null).length;
  const names = conflictSides(state);
  const [at, setAt] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  const go = (i: number) => {
    const next = (i + total) % total;
    setAt(next);
    const card = body.current?.querySelector<HTMLElement>(`[data-conflict="${next}"]`);
    card?.scrollIntoView({ block: "nearest" });
    card?.focus({ preventScroll: true });
  };
  const choose = (i: number, c: ConflictChoice) => {
    if (working === null) return;
    const next = choices.map((old, k) => (k === i ? c : old));
    onChoices(working, next);
    if (next.every((x) => x !== null)) void onResolve({ kind: "content", content: resolveSegments(segments, next) });
  };

  const whole =
    sides === null
      ? null
      : sides.binary
        ? "This file is not text. Pick one side."
        : sides.tooLarge
          ? "This file is too large to show here. Pick one side, or open it."
          : sides.working === null || sides.ours === null || sides.theirs === null
            ? "One side deleted this file. Pick the side to keep."
            : total === 0 && state.files.some((f) => f.path === path && f.conflicts !== 0)
              ? "Git could not merge this file line by line. Pick one side."
              : null;

  return (
    <>
      <FileHead path={path} note={total > 0 && whole === null ? <span data-testid="scm-conflict-left" className="shrink-0 text-ui-sm text-s3-muted">{`${open} of ${total} left`}</span> : null}>
        {total > 0 && whole === null ? (
          <>
            <HeadButton icon="chevronUp" label="Previous conflict" onClick={() => go(at - 1)} />
            <HeadButton icon="chevronDown" label="Next conflict" onClick={() => go(at + 1)} />
          </>
        ) : null}
        <OpenButton projectId={projectId} target={target} path={path} />
      </FileHead>
      {error !== null ? (
        <p role="alert" className="px-4 py-3 text-ui-sm text-status-danger">
          {error}
        </p>
      ) : null}
      <div ref={body} className="min-h-0 flex-1 overflow-auto py-2.5">
        {sides === null ? (
          error === null ? (
            <Loading />
          ) : null
        ) : whole !== null ? (
          <WholeFile text={whole} names={names} sides={sides} readOnly={readOnly} onPick={(side) => void onResolve({ kind: side })} />
        ) : total === 0 ? (
          <div className="mx-4 my-2 flex items-center gap-3 rounded-card bg-surface py-3 pr-2 pl-3.5 text-ui-sm text-s3-muted shadow-outline">
            <span className="flex-1">The conflicts in this file were edited out.</span>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              data-testid="scm-conflict-save"
              className={cn(CARD_BUTTON, FILLED)}
              disabled={readOnly || working === null}
              onClick={() => void onResolve({ kind: "content", content: working ?? "" })}
            >
              Mark as done
            </Button>
          </div>
        ) : (
          <ConflictText
            path={path}
            blocks={conflictBlocks(segments, choices)}
            names={names}
            choices={choices}
            total={total}
            readOnly={readOnly}
            onChoose={choose}
            onAt={setAt}
          />
        )}
      </div>
    </>
  );
}

type SideName = ReturnType<typeof conflictSides>[number];

/** No lines to choose from: one side or the other, whole. */
function WholeFile({
  text,
  names,
  sides,
  readOnly,
  onPick,
}: {
  readonly text: string;
  readonly names: ReadonlyArray<SideName>;
  readonly sides: ScmConflictSides;
  readonly readOnly: boolean;
  readonly onPick: (side: "ours" | "theirs") => void;
}) {
  return (
    <div className="mx-4 my-2 overflow-hidden rounded-card bg-surface shadow-outline">
      <p className="border-b border-sidebar-line px-3.5 py-2.5 text-ui-sm text-s3-muted">{text}</p>
      {names.map((n) => (
        <div key={n.side} className="flex h-10 items-center gap-1.75 pr-2 pl-3.5 text-ui-sm">
          <SideTitle name={n} />
          {!sides.binary && !sides.tooLarge && sides[n.side] === null ? <span className="shrink-0 text-s3-muted">(deleted)</span> : null}
          <span className="flex-1" />
          <Button type="button" size="xs" variant="ghost" data-testid={`scm-conflict-${n.side}`} aria-label={`Use ${n.name.toLowerCase()}`} className={cn(CARD_BUTTON, FILLED)} disabled={readOnly} onClick={() => onPick(n.side)}>
            Use this
          </Button>
        </div>
      ))}
    </div>
  );
}

const SideTitle = ({ name }: { readonly name: SideName }) => (
  <>
    <span className="font-semibold text-text">{name.name}</span>
    <span className="min-w-0 truncate text-s3-muted" title={name.from}>
      {name.from}
    </span>
  </>
);

function Lines({ from, lines, tokens }: { readonly from: number; readonly lines: ReadonlyArray<string>; readonly tokens: ReadonlyArray<ReadonlyArray<Token>> | null }) {
  return (
    <div className="shiki-dual w-max min-w-full font-mono text-ui-sm leading-5.25">
      {lines.map((line, i) => (
        <div key={i} className="flex">
          <span aria-hidden="true" className="w-13 shrink-0 pr-4 text-right text-s3-muted select-none tabular-nums">
            {from + i}
          </span>
          <span className="pr-4 whitespace-pre text-text">
            {tokens?.[i] === undefined
              ? line
              : tokens[i].map((t, k) => (
                  <span key={k} style={t.style}>
                    {t.content}
                  </span>
                ))}
          </span>
        </div>
      ))}
    </div>
  );
}

/** A stretch without conflicts; a long one folds its middle. */
function PlainText({ from, lines, tokens }: { readonly from: number; readonly lines: ReadonlyArray<string>; readonly tokens: ReadonlyArray<ReadonlyArray<Token>> | null }) {
  const [all, setAll] = useState(false);
  const hidden = lines.length - 2 * CONTEXT;
  if (all || hidden < CONTEXT) return <Lines from={from} lines={lines} tokens={tokens} />;
  return (
    <>
      <Lines from={from} lines={lines.slice(0, CONTEXT)} tokens={tokens?.slice(0, CONTEXT) ?? null} />
      <button
        type="button"
        onClick={() => setAll(true)}
        className="my-1 flex h-7 w-full items-center gap-2 bg-s3-fill px-4 text-ui-sm text-s3-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
      >
        <Icon name="chevronUpDown" size="sm" />
        Show {hidden} lines
      </button>
      <Lines from={from + lines.length - CONTEXT} lines={lines.slice(-CONTEXT)} tokens={tokens?.slice(-CONTEXT) ?? null} />
    </>
  );
}

function ConflictText({
  path,
  blocks,
  names,
  choices,
  total,
  readOnly,
  onChoose,
  onAt,
}: {
  readonly path: string;
  readonly blocks: ReadonlyArray<ConflictBlock>;
  readonly names: ReadonlyArray<SideName>;
  readonly choices: Choices;
  readonly total: number;
  readonly readOnly: boolean;
  readonly onChoose: (index: number, c: ConflictChoice) => void;
  readonly onAt: (index: number) => void;
}) {
  // Both versions of the file are coloured whole, so a string that opens above a conflict reads right in it.
  const text = (side: "ours" | "theirs") => blocks.flatMap((b) => (b.kind === "text" ? b.lines : b[side])).join("\n");
  const ours = useTokens(text("ours"), path);
  const theirs = useTokens(text("theirs"), path);
  let o = 0;
  let t = 0;
  return blocks.map((b, i) => {
    const [ownFrom, theirFrom] = [o, t];
    if (b.kind === "text") {
      o += b.lines.length;
      t += b.lines.length;
      return <PlainText key={i} from={b.from} lines={b.lines} tokens={ours?.slice(ownFrom, o) ?? null} />;
    }
    o += b.ours.length;
    t += b.theirs.length;
    return (
      <ConflictCard
        key={i}
        block={b}
        tokens={{ ours: ours?.slice(ownFrom, o) ?? null, theirs: theirs?.slice(theirFrom, t) ?? null }}
        names={names}
        choice={choices[b.index] ?? null}
        total={total}
        readOnly={readOnly}
        onChoose={(c) => onChoose(b.index, c)}
        onFocus={() => onAt(b.index)}
      />
    );
  });
}

const CARD_BUTTON = "h-6.5 px-2.5 text-ui-sm";

function ConflictCard({
  block: b,
  tokens,
  names,
  choice,
  total,
  readOnly,
  onChoose,
  onFocus,
}: {
  readonly block: Extract<ConflictBlock, { kind: "conflict" }>;
  readonly tokens: Readonly<Record<"ours" | "theirs", ReadonlyArray<ReadonlyArray<Token>> | null>>;
  readonly names: ReadonlyArray<SideName>;
  readonly choice: ConflictChoice | null;
  readonly total: number;
  readonly readOnly: boolean;
  readonly onChoose: (c: ConflictChoice) => void;
  readonly onFocus: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const edited = choice !== null && typeof choice === "object" ? choice.text : null;
  const startEdit = () => setEditing(edited ?? (choice === "ours" || choice === "theirs" ? b[choice] : [...b.ours, ...b.theirs]).join("\n"));
  return (
    <section
      data-testid="scm-conflict-region"
      data-conflict={b.index}
      data-choice={choice === null ? undefined : typeof choice === "string" ? choice : "edited"}
      aria-label={`Conflict ${b.index + 1} of ${total}`}
      tabIndex={-1}
      onFocus={onFocus}
      className="mx-4 my-2 overflow-hidden rounded-card bg-surface shadow-outline outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <div className="flex h-9.5 items-center gap-1 border-b border-sidebar-line pr-2 pl-3.5 text-ui-sm text-s3-muted">
        <span className="min-w-0 flex-1 truncate">{`Conflict ${b.index + 1} of ${total}`}</span>
        <Button type="button" size="xs" variant="quiet" data-testid="scm-region-both" aria-pressed={choice === "both"} className={CARD_BUTTON} disabled={readOnly || editing !== null} onClick={() => onChoose("both")}>
          {choice === "both" ? <Icon name="check" size="sm" /> : null}
          {choice === "both" ? "Both kept" : "Keep both"}
        </Button>
        <Button type="button" size="xs" variant="quiet" data-testid="scm-region-edit" aria-pressed={edited !== null} className={CARD_BUTTON} disabled={readOnly || editing !== null} onClick={startEdit}>
          <Icon name={edited === null ? "edit" : "check"} size="sm" />
          {edited === null ? "Edit" : "Edited"}
        </Button>
      </div>
      {editing !== null ? (
        <div className="flex flex-col gap-2 p-3">
          <Textarea
            data-testid="scm-region-text"
            aria-label={`Your lines for conflict ${b.index + 1}`}
            autoFocus
            spellCheck={false}
            value={editing}
            rows={Math.min(20, Math.max(3, editing.split("\n").length + 1))}
            onChange={(e) => setEditing(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setEditing(null);
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                setEditing(null);
                onChoose({ text: editing });
              }
            }}
            className="field-sizing-fixed resize-y bg-bg font-mono text-ui-sm text-text"
          />
          <div className="flex justify-end gap-1">
            <Button type="button" size="xs" variant="quiet" className={CARD_BUTTON} onClick={() => setEditing(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              size="xs"
              data-testid="scm-region-use"
              className={CARD_BUTTON}
              disabled={readOnly}
              onClick={() => {
                setEditing(null);
                onChoose({ text: editing });
              }}
            >
              Use these lines
            </Button>
          </div>
        </div>
      ) : edited !== null ? (
        <div className="overflow-x-auto pt-2 pb-3">
          <Lines from={b.from} lines={edited === "" ? [] : edited.split("\n")} tokens={null} />
          {edited === "" ? <p className="px-3.5 text-ui-sm text-s3-muted">No lines: both sides are left out.</p> : null}
        </div>
      ) : (
        <div className="flex flex-col @3xl:flex-row">
          {names.map((n, i) => (
            <div key={n.side} data-side={n.side} className={cn("min-w-0 flex-1", i === 1 && "border-sidebar-line max-@3xl:border-t @3xl:border-l")}>
              <div className="flex h-10 items-center gap-1.75 pr-2 pl-3.5 text-ui-sm">
                <SideTitle name={n} />
                <span className="flex-1" />
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  data-testid={`scm-region-${n.side}`}
                  aria-label={`${choice === n.side ? "Used" : "Use this"}: ${n.name.toLowerCase()}`}
                  aria-pressed={choice === n.side}
                  className={cn(CARD_BUTTON, FILLED)}
                  disabled={readOnly}
                  onClick={() => onChoose(n.side)}
                >
                  {choice === n.side ? <Icon name="check" size="sm" /> : null}
                  {choice === n.side ? "Used" : "Use this"}
                </Button>
              </div>
              <div className="overflow-x-auto pt-1 pb-3">
                {b[n.side].length === 0 ? <p className="px-3.5 text-ui-sm text-s3-muted">No lines here</p> : <Lines from={b.from} lines={b[n.side]} tokens={tokens[n.side]} />}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
