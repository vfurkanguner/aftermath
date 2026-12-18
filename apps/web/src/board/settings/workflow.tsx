import {
  AUTO_PIPELINE_COPY,
  AUTO_ROUNDS_MAX,
  AUTO_ROUNDS_MIN,
  type AgentInfo,
  BOARD_COLUMN_ACTION_STAGES,
  BOARD_COLUMN_ACTIONS,
  BOARD_COLUMN_EFFORTS,
  BOARD_COLUMN_LABELS,
  BOARD_COLUMN_NAME_MAX,
  BOARD_COLUMN_WIP_MAX,
  BOARD_COLUMNS,
  BOARD_STAGE_ACTIONS,
  type BoardColumn,
  type BoardColumnAction,
  type BoardColumnDef,
  type BoardPresets,
  type BoardSettings as BoardSettingsData,
  boardColumnsInvalid,
  columnActionOf,
  PRESET_KINDS,
  PRESET_MAX_CHARS,
  type PresetKind,
  RESET_TO_DEFAULT_COPY,
  UPDATE_FROM_MAIN_COPY,
  UPDATE_FROM_MAIN_DEFAULT,
  WATCHDOG_MIN_MAX,
  WATCHDOG_MIN_MIN,
  type WatchdogLimits,
} from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { Icon, type IconName } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { getBoardPresets, setBoardPresets, setPipelineSettings } from "@/data/board";
import { setBoardColumns, useBoardColumns } from "@/data/board-columns";
import { call } from "@/data/connection";
import { cn } from "@/lib/utils";
import { ACTION_COPY, COLUMNS_INVALID_COPY, moveColumn, newColumnId } from "./columns-view";
import { BlockRow, HINT, NATIVE_SELECT, Row, SaveRow, Stepper, useDirty, useSettingsSheet } from "./rows";

/** The combobox value for "no choice" (the board default, the default next column). */
const DEFAULT_AGENT = "__default";

/*
 * Workflow (UI v3 BoardSettingsSheetSlack, P7b): the board's columns, top to bottom, each opening
 * its page (name, what it counts as, max cards, what happens when a card arrives, the agent and
 * prompt, the next steps); a new column; then the pipeline (auto review, rounds, watchdog and the
 * default prompts), saved together as the Pipeline dialog was (`board-pipeline-settings`).
 */

type Page = { readonly kind: "list" } | { readonly kind: "column"; readonly id: string } | { readonly kind: "new" };

export function WorkflowPane({ projectId }: { projectId: string }) {
  const [page, setPage] = useState<Page>({ kind: "list" });
  const board = useBoardColumns(projectId);
  // The list stays mounted (hidden) under a column's page: the pipeline's unsaved edits are kept.
  return (
    <>
      {page.kind === "list" ? null : (
        <ColumnPage
          key={page.kind === "column" ? page.id : "new"}
          projectId={projectId}
          columns={board.columns}
          editing={page.kind === "column" ? page.id : null}
          onDone={() => setPage({ kind: "list" })}
        />
      )}
      <div hidden={page.kind !== "list"} className="flex flex-col gap-7">
        <ColumnList projectId={projectId} columns={board.columns} custom={board.custom} onOpen={(id) => setPage({ kind: "column", id })} onAdd={() => setPage({ kind: "new" })} />
        <PipelineGroup projectId={projectId} />
      </div>
    </>
  );
}

// ---------------------------------------------------------------- the columns

const STAGE_ICON: Readonly<Record<BoardColumn, IconName>> = {
  backlog: "backlog",
  todo: "todo",
  in_progress: "inProgress",
  review: "review",
  test: "test",
  merge: "merge",
  done: "done",
};

/** Actions that start no agent turn: no agent or prompt to set. */
const NO_TURN: ReadonlySet<BoardColumnAction> = new Set(["none", "ask", "merge"]);

const COLUMNS_COPY = {
  title: "Columns",
  hint: "Cards move top to bottom. Open a column to set what happens there; drag one to reorder it within its stage.",
  add: "Add column",
  reset: "Use the fixed columns",
  customPrompt: "Custom prompt",
  maxCards: (n: number) => `Max ${n} cards`,
} as const;

function ColumnList({
  projectId,
  columns,
  custom,
  onOpen,
  onAdd,
}: {
  projectId: string;
  columns: ReadonlyArray<BoardColumnDef>;
  custom: boolean;
  onOpen: (id: string) => void;
  onAdd: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // P8a: a column is dragged among its own stage's columns (its `countsAs` never changes).
  const [drag, setDrag] = useState<{ readonly from: number; readonly over: number | null } | null>(null);
  const reorder = async (from: number, to: number): Promise<void> => {
    const next = moveColumn(columns, from, to);
    if (next === null || busy) return;
    setBusy(true);
    const r = await setBoardColumns(projectId, next);
    setBusy(false);
    setError(r.ok ? null : r.error);
  };
  const reset = async (): Promise<void> => {
    setBusy(true);
    const r = await setBoardColumns(projectId, []);
    setBusy(false);
    setError(r.ok ? null : r.error);
  };
  return (
    <Section
      title={COLUMNS_COPY.title}
      description={COLUMNS_COPY.hint}
      data-testid="workflow-columns"
      actions={
        <>
          {custom ? (
            <Button type="button" size="sm" variant="ghost" data-testid="workflow-reset-columns" disabled={busy} onClick={() => void reset()}>
              {COLUMNS_COPY.reset}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="outline" data-testid="workflow-add-column" onClick={onAdd}>
            <Icon name="add" aria-hidden="true" />
            {COLUMNS_COPY.add}
          </Button>
        </>
      }
    >
      {columns.map((c, i) => {
        const action = columnActionOf(c);
        const bits = [ACTION_COPY[action].label, c.prompt !== undefined && c.prompt.trim() !== "" ? COLUMNS_COPY.customPrompt : null, c.wip === undefined ? null : COLUMNS_COPY.maxCards(c.wip)].filter(
          (b): b is string => b !== null,
        );
        return (
          <button
            key={c.id}
            type="button"
            data-slot="setting-row"
            data-testid="workflow-column"
            data-column-id={c.id}
            data-drop={drag !== null && drag.over === i && drag.from !== i ? "true" : undefined}
            draggable={!busy}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            onClick={() => onOpen(c.id)}
            onKeyDown={(e) => {
              if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
              e.preventDefault();
              void reorder(i, e.key === "ArrowUp" ? i - 1 : i + 1);
            }}
            onDragStart={(e) => {
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData("text/plain", c.id);
              setDrag({ from: i, over: null });
            }}
            onDragOver={(e) => {
              if (drag === null || moveColumn(columns, drag.from, i) === null) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (drag.over !== i) setDrag({ from: drag.from, over: i });
            }}
            onDragLeave={() => (drag !== null && drag.over === i ? setDrag({ from: drag.from, over: null }) : undefined)}
            onDrop={(e) => {
              e.preventDefault();
              const from = drag?.from;
              setDrag(null);
              if (from !== undefined) void reorder(from, i);
            }}
            onDragEnd={() => setDrag(null)}
            className={cn(
              "group flex min-h-14 items-center gap-3 px-3.5 py-2.5 text-left outline-none hover:bg-s3-fill focus-visible:bg-s3-fill",
              drag !== null && drag.from === i && "opacity-50",
              drag !== null && drag.over === i && drag.from !== i && "bg-s3-fill-2",
            )}
          >
            <Icon name="chevronUpDown" size="sm" className="cursor-grab text-text-muted opacity-0 group-hover:opacity-100" aria-hidden="true" />
            <span className="w-4 text-ui-sm text-text-muted tabular-nums">{i + 1}</span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center gap-2">
                <span className="truncate text-ui-base font-medium text-text">{c.name}</span>
                <span className="flex shrink-0 items-center gap-1 text-ui-sm text-text-muted">
                  <Icon name={STAGE_ICON[c.countsAs]} size="sm" aria-hidden="true" />
                  {BOARD_COLUMN_LABELS[c.countsAs]}
                </span>
              </span>
              <span className="flex items-center gap-1.5 truncate text-ui-sm text-text-muted">
                <Icon name={ACTION_COPY[action].icon} size="sm" aria-hidden="true" />
                {bits.join(" · ")}
              </span>
            </span>
            <Icon name="chevronRight" size="sm" className="text-text-muted group-hover:text-text" aria-hidden="true" />
          </button>
        );
      })}
      {error === null ? null : (
        <p role="alert" className="px-3.5 py-2.5 text-ui-sm text-danger">
          {error}
        </p>
      )}
    </Section>
  );
}

const COLUMN_COPY = {
  workflow: "Workflow",
  newColumn: "New column",
  column: "Column",
  name: "Name",
  position: "Position",
  after: (name: string) => `After ${name}`,
  countsAs: "Counts as",
  builtIn: "A built-in column keeps its stage.",
  maxCards: "Max cards here",
  maxCardsHint: "0: no limit. Only the first Started column has one.",
  arrives: "When a card arrives",
  agent: "Agent",
  runsWith: "Runs with",
  boardDefault: "The board's agent",
  promptPlaceholder: "Tell the agent what to do with a card in this column. Leave empty to use the default.",
  insert: "Insert",
  done: "When the agent is done",
  approved: "Approved",
  changes: "Changes needed",
  nextDefault: "Default",
  delete: "Delete column",
  cancel: "Cancel",
  save: "Save",
  add: "Add column",
  fewer: "Fewer cards",
  more: "More cards",
} as const;


const INSERTS = ["{card.title}", "{card.description}"] as const;


/** `columns` with `draft` in place of `editing` (or inserted after index `after`), as it would be saved. */
const withDraft = (columns: ReadonlyArray<BoardColumnDef>, draft: BoardColumnDef, editing: string | null, after: number): BoardColumnDef[] =>
  editing === null ? [...columns.slice(0, after + 1), draft, ...columns.slice(after + 1)] : columns.map((c) => (c.id === editing ? draft : c));

/** A column without its empty optional fields (a stored column never has `prompt: ""`). */
const tidy = (c: BoardColumnDef): BoardColumnDef => {
  const { prompt, wip, action, onApproved, onChangesRequested, ...rest } = c;
  return {
    ...rest,
    ...(prompt === undefined || prompt.trim() === "" ? {} : { prompt }),
    ...(wip === undefined || wip === 0 ? {} : { wip }),
    ...(action === undefined || action === BOARD_STAGE_ACTIONS[c.countsAs] ? {} : { action }),
    ...(onApproved === undefined ? {} : { onApproved }),
    ...(onChangesRequested === undefined ? {} : { onChangesRequested }),
  };
};

function ColumnPage({
  projectId,
  columns,
  editing,
  onDone,
}: {
  projectId: string;
  columns: ReadonlyArray<BoardColumnDef>;
  editing: string | null;
  onDone: () => void;
}) {
  const original = editing === null ? undefined : columns.find((c) => c.id === editing);
  const [draft, setDraft] = useState<BoardColumnDef>(original ?? { id: "", name: "", countsAs: "review" });
  // A new column goes after the last Review column by default.
  const [after, setAfter] = useState(() => {
    const last = columns.map((c) => c.countsAs).lastIndexOf("review");
    return last === -1 ? columns.length - 1 : last;
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [agents, setAgents] = useState<ReadonlyArray<AgentInfo>>([]);
  const prompt = useRef<HTMLTextAreaElement>(null);
  useDirty("column", JSON.stringify(original === undefined ? { id: "", name: "", countsAs: "review" } : original) !== JSON.stringify(draft));

  useEffect(() => {
    let live = true;
    void call((c) => c.GetAgents({})).then((r) => {
      if (live && r.ok) setAgents(r.value);
    });
    return () => {
      live = false;
    };
  }, []);

  const builtIn = original !== undefined && (BOARD_COLUMNS as ReadonlyArray<string>).includes(original.id);
  const id = editing ?? newColumnId(draft.name, columns.map((c) => c.id));
  const next = withDraft(columns, tidy({ ...draft, id }), editing, after);
  const firstStarted = next.find((c) => c.countsAs === "in_progress");
  const wipHere = firstStarted?.id === id;
  const action = columnActionOf(draft);
  const set = (patch: Partial<BoardColumnDef>): void => {
    setError(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const setStage = (stage: BoardColumn): void =>
    set({ countsAs: stage, action: draft.action !== undefined && BOARD_COLUMN_ACTION_STAGES[draft.action].includes(stage) ? draft.action : undefined });

  const save = async (list: ReadonlyArray<BoardColumnDef>): Promise<void> => {
    const invalid = boardColumnsInvalid(list);
    if (invalid !== null) {
      setError(COLUMNS_INVALID_COPY[invalid] ?? invalid);
      return;
    }
    setBusy(true);
    const r = await setBoardColumns(projectId, list);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    onDone();
  };

  const insert = (text: string): void => {
    const el = prompt.current;
    const current = draft.prompt ?? "";
    const at = el === null ? current.length : el.selectionStart;
    const end = el === null ? current.length : el.selectionEnd;
    set({ prompt: current.slice(0, at) + text + current.slice(end) });
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(at + text.length, at + text.length);
    });
  };

  const agent = agents.find((a) => a.id === draft.agent?.provider);
  const others = next.filter((c) => c.id !== id);
  const verdicts = draft.countsAs === "review" || draft.countsAs === "test";
  return (
    <div data-testid="workflow-column-page" className="flex min-h-full flex-col gap-6">
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-ui-base">
        <button type="button" data-testid="column-back" onClick={onDone} className="text-text-muted hover:text-text">
          {COLUMN_COPY.workflow}
        </button>
        <Icon name="chevronRight" size="sm" className="text-text-muted" aria-hidden="true" />
        <span className="font-medium text-text">{editing === null ? COLUMN_COPY.newColumn : (original?.name ?? editing)}</span>
      </nav>
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="flex flex-col gap-6">
          <Section title={COLUMN_COPY.column} icon={<StepMark n={1} />}>
            <Row label={COLUMN_COPY.name}>
              <Input
                data-testid="column-name"
                aria-label={COLUMN_COPY.name}
                className="h-8 w-48 text-ui-base"
                value={draft.name}
                maxLength={BOARD_COLUMN_NAME_MAX}
                autoFocus={editing === null}
                onChange={(e) => set({ name: e.target.value })}
              />
            </Row>
            {editing === null ? (
              <Row label={COLUMN_COPY.position}>
                <select
                  data-testid="column-position"
                  aria-label={COLUMN_COPY.position}
                  className={NATIVE_SELECT}
                  value={after}
                  onChange={(e) => {
                    const i = Number(e.target.value);
                    setAfter(i);
                    const stage = columns[i]?.countsAs;
                    if (stage !== undefined) setStage(stage);
                  }}
                >
                  {columns.map((c, i) => (
                    <option key={c.id} value={i}>
                      {COLUMN_COPY.after(c.name)}
                    </option>
                  ))}
                </select>
              </Row>
            ) : null}
            <Row label={COLUMN_COPY.countsAs} hint={builtIn ? COLUMN_COPY.builtIn : undefined}>
              <select
                data-testid="column-counts-as"
                aria-label={COLUMN_COPY.countsAs}
                className={NATIVE_SELECT}
                value={draft.countsAs}
                disabled={builtIn}
                onChange={(e) => setStage(e.target.value as BoardColumn)}
              >
                {BOARD_COLUMNS.map((s) => (
                  <option key={s} value={s}>
                    {BOARD_COLUMN_LABELS[s]}
                  </option>
                ))}
              </select>
            </Row>
            {wipHere ? (
              <Row label={COLUMN_COPY.maxCards} hint={COLUMN_COPY.maxCardsHint}>
                <Stepper
                  testId="column-wip"
                  value={draft.wip ?? 0}
                  min={0}
                  max={BOARD_COLUMN_WIP_MAX}
                  fewer={COLUMN_COPY.fewer}
                  more={COLUMN_COPY.more}
                  onChange={(n) => set({ wip: n === 0 ? undefined : n })}
                />
              </Row>
            ) : null}
          </Section>
          <Section title={COLUMN_COPY.arrives} icon={<StepMark n={2} />} grouped={false}>
            <div role="radiogroup" aria-label={COLUMN_COPY.arrives} className="grid grid-cols-2 gap-2">
              {BOARD_COLUMN_ACTIONS.map((a) => {
                const allowed = BOARD_COLUMN_ACTION_STAGES[a].includes(draft.countsAs);
                const on = action === a;
                return (
                  <button
                    key={a}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    data-testid={`column-action-${a}`}
                    disabled={!allowed}
                    onClick={() => set({ action: a })}
                    className={cn(
                      "flex items-center gap-2.5 rounded-card border px-3 py-2 text-left outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40",
                      on ? "border-text-muted bg-s3-fill-2" : "border-sidebar-line bg-surface hover:bg-s3-fill disabled:hover:bg-surface",
                    )}
                  >
                    <Icon name={ACTION_COPY[a].icon} size="sm" className="text-text-muted" aria-hidden="true" />
                    <span className="flex min-w-0 flex-col">
                      <span className="truncate text-ui-base text-text">{ACTION_COPY[a].label}</span>
                      <span className="truncate text-ui-sm text-text-muted">{ACTION_COPY[a].hint}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </Section>
        </div>
        <div className="flex flex-col gap-6">
          {NO_TURN.has(action) ? null : (
            <Section title={COLUMN_COPY.agent} icon={<StepMark n={3} />} grouped={false}>
              <div className="flex flex-col gap-2">
                <div className="flex flex-col rounded-card border border-sidebar-line bg-surface">
                  <Row label={COLUMN_COPY.runsWith}>
                    <Combobox
                      data-testid="column-agent-provider"
                      aria-label={COLUMN_COPY.runsWith}
                      size="sm"
                      className="max-w-60"
                      value={draft.agent?.provider ?? DEFAULT_AGENT}
                      options={[{ value: DEFAULT_AGENT, label: COLUMN_COPY.boardDefault }, ...agents.map((a) => ({ value: a.id, label: a.label, icon: <AgentMark kind={a.id} className="size-4 [&_svg]:size-3" /> }))]}
                      onValueChange={(v) => {
                        const pick = agents.find((a) => a.id === v);
                        set({ agent: pick === undefined ? undefined : { provider: pick.id, model: pick.models[0]?.id ?? "default" } });
                      }}
                    />
                    {draft.agent === undefined ? null : (
                      <>
                        <Combobox
                          data-testid="column-agent-model"
                          aria-label="Model"
                          size="sm"
                          className="max-w-48"
                          value={draft.agent.model}
                          options={(agent?.models ?? [{ id: draft.agent.model, label: draft.agent.model }]).map((m) => ({ value: m.id, label: m.label }))}
                          onValueChange={(v) => draft.agent !== undefined && set({ agent: { ...draft.agent, model: v } })}
                        />
                        <select
                          data-testid="column-agent-effort"
                          aria-label="Effort"
                          className={NATIVE_SELECT}
                          value={draft.agent.effort ?? ""}
                          onChange={(e) => {
                            if (draft.agent === undefined) return;
                            const { effort: _effort, ...rest } = draft.agent;
                            const effort = BOARD_COLUMN_EFFORTS.find((x) => x === e.target.value);
                            set({ agent: effort === undefined ? rest : { ...rest, effort } });
                          }}
                        >
                          <option value="">Effort</option>
                          {BOARD_COLUMN_EFFORTS.map((x) => (
                            <option key={x} value={x}>
                              {x[0]?.toUpperCase() + x.slice(1)}
                            </option>
                          ))}
                        </select>
                      </>
                    )}
                  </Row>
                </div>
                <div className="flex flex-col rounded-card border border-sidebar-line bg-surface">
                  <Textarea
                    ref={prompt}
                    data-testid="column-prompt"
                    aria-label="Prompt"
                    value={draft.prompt ?? ""}
                    maxLength={PRESET_MAX_CHARS}
                    placeholder={COLUMN_COPY.promptPlaceholder}
                    onChange={(e) => set({ prompt: e.target.value })}
                    className="min-h-36 resize-y rounded-none border-0 bg-transparent font-mono text-ui-sm shadow-none focus-visible:ring-0 md:text-ui-sm"
                  />
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-sidebar-line px-3 py-2">
                    <span className={HINT}>{COLUMN_COPY.insert}</span>
                    {INSERTS.map((t) => (
                      <button
                        key={t}
                        type="button"
                        data-testid="column-prompt-insert"
                        onClick={() => insert(t)}
                        className="rounded-md border border-sidebar-line px-1.5 py-0.5 font-mono text-ui-xs text-text hover:bg-s3-fill"
                      >
                        {t}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </Section>
          )}
          {verdicts ? (
            <Section title={COLUMN_COPY.done} icon={<StepMark n={NO_TURN.has(action) ? 3 : 4} />}>
              <NextStep label={COLUMN_COPY.approved} icon="check" testId="column-on-approved" value={draft.onApproved} options={others} onChange={(v) => set({ onApproved: v })} />
              <NextStep label={COLUMN_COPY.changes} icon="undo" testId="column-on-changes" value={draft.onChangesRequested} options={others} onChange={(v) => set({ onChangesRequested: v })} />
            </Section>
          ) : null}
        </div>
      </div>
      <div className="mt-auto flex items-center gap-2">
        {original === undefined ? null : (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="column-delete"
            disabled={busy}
            onClick={() => void save(columns.filter((c) => c.id !== original.id))}
          >
            <Icon name="delete" aria-hidden="true" />
            {COLUMN_COPY.delete}
          </Button>
        )}
        <div className="min-w-0 flex-1">
          {error === null ? null : (
            <p role="alert" data-testid="column-error" className="text-right text-ui-sm text-danger">
              {error}
            </p>
          )}
        </div>
        <Button type="button" size="sm" variant="outline" data-testid="column-cancel" onClick={onDone}>
          {COLUMN_COPY.cancel}
        </Button>
        <Button type="button" size="sm" data-testid="column-save" disabled={busy} onClick={() => void save(next)}>
          {editing === null ? COLUMN_COPY.add : COLUMN_COPY.save}
        </Button>
      </div>
    </div>
  );
}

function StepMark({ n }: { n: number }) {
  return <span className="flex size-5 items-center justify-center rounded-md bg-s3-fill-2 text-ui-xs font-medium text-text tabular-nums">{n}</span>;
}

function NextStep({
  label,
  icon,
  testId,
  value,
  options,
  onChange,
}: {
  label: string;
  icon: IconName;
  testId: string;
  value: string | undefined;
  options: ReadonlyArray<BoardColumnDef>;
  onChange: (value: string | undefined) => void;
}) {
  return (
    <Row
      label={
        <span className="flex items-center gap-2">
          <Icon name={icon} size="sm" className="text-text-muted" aria-hidden="true" />
          {label}
        </span>
      }
    >
      <Combobox
        data-testid={testId}
        aria-label={label}
        size="sm"
        className="max-w-60"
        value={value ?? DEFAULT_AGENT}
        options={[{ value: DEFAULT_AGENT, label: COLUMN_COPY.nextDefault }, ...options.map((c) => ({ value: c.id, label: c.name }))]}
        onValueChange={(v) => onChange(v === DEFAULT_AGENT ? undefined : v)}
      />
    </Row>
  );
}

// ---------------------------------------------------------------- the pipeline

const PIPELINE_COPY = {
  title: "Pipeline",
  rounds: "Ask a person after",
  roundsHint: "Automatic returns to In progress per card.",
  roundsUnit: "rounds",
  fewer: "Fewer automatic rounds",
  more: "More automatic rounds",
  watchdog: "Stop a stuck turn (minutes)",
  watchdogHint: "A card turn past these limits is stopped and retried once.",
  presets: "Default prompts",
  presetsHint: "Added to every run of that kind on this board.",
  loadFailed: "Could not load the pipeline settings.",
  useDefault: "Use the default",
} as const;

const PRESET_LABEL: Readonly<Record<PresetKind, string>> = {
  implement: "Implement",
  review: "Review",
  test: "Test",
};

/** C1 §4: the watchdog's limits, in the order shown. */
const WATCHDOG_FIELDS: ReadonlyArray<{ readonly key: keyof WatchdogLimits; readonly label: string }> = [
  { key: "idleMin", label: "No progress for" },
  { key: "implementMin", label: "Implement or fix turn" },
  { key: "reviewMin", label: "Review turn" },
  { key: "testMin", label: "Test-writing turn" },
  { key: "suiteIdleMin", label: "Test runner silent for" },
];
const sameLimits = (a: WatchdogLimits, b: WatchdogLimits): boolean => WATCHDOG_FIELDS.every(({ key }) => a[key] === b[key]);
const PIPELINE_FIELDS = ["autoPipeline", "updateFromMain", "autoRounds", "watchdog"] as const;

interface PipelineForm {
  readonly auto: boolean;
  readonly updateFromMain: boolean;
  readonly rounds: number;
  readonly watchdog: WatchdogLimits;
  readonly presets: Readonly<Record<PresetKind, string>>;
}

/** The text a preset's box starts with: what is stored, else the default (stored empty = default). */
const shownPreset = (presets: BoardPresets, kind: PresetKind): string => (presets[kind] === "" ? presets.defaults[kind] : presets[kind]);

const pipelineFormOf = (s: BoardSettingsData, presets: BoardPresets): PipelineForm => ({
  auto: s.autoPipeline,
  updateFromMain: s.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT,
  rounds: s.autoRounds,
  watchdog: s.watchdog,
  presets: { implement: shownPreset(presets, "implement"), review: shownPreset(presets, "review"), test: shownPreset(presets, "test") },
});

/**
 * "Run the pipeline automatically", "Update from main", the rounds, the watchdog (this board's,
 * P7a) and the three default prompts, saved together with Save. A prompt box holds the default text
 * when nothing is stored; a box saved with the default's text stores nothing.
 */
function PipelineGroup({ projectId }: { projectId: string }) {
  const sheet = useSettingsSheet();
  const [loaded, setLoaded] = useState<{ settings: BoardSettingsData; presets: BoardPresets } | null>(null);
  const [form, setForm] = useState<PipelineForm | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void Promise.all([call((c) => c.GetBoardSettings({ projectId })), getBoardPresets(projectId)]).then(([s, presets]) => {
      if (!live) return;
      if (!s.ok || presets === null) {
        setError(PIPELINE_COPY.loadFailed);
        return;
      }
      setError(null);
      setLoaded({ settings: s.value, presets });
      setForm(pipelineFormOf(s.value, presets));
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  const dirty = form !== null && loaded !== null && JSON.stringify(form) !== JSON.stringify(pipelineFormOf(loaded.settings, loaded.presets));
  useDirty("pipeline", dirty);

  const save = async (): Promise<void> => {
    if (form === null || loaded === null) return;
    setBusy(true);
    setError(null);
    const settingsPatch: { autoPipeline?: boolean; updateFromMain?: boolean; autoRounds?: number; watchdog?: WatchdogLimits } = {};
    if (form.auto !== loaded.settings.autoPipeline) settingsPatch.autoPipeline = form.auto;
    if (form.updateFromMain !== (loaded.settings.updateFromMain ?? UPDATE_FROM_MAIN_DEFAULT)) settingsPatch.updateFromMain = form.updateFromMain;
    if (form.rounds !== loaded.settings.autoRounds) settingsPatch.autoRounds = form.rounds;
    if (!sameLimits(form.watchdog, loaded.settings.watchdog)) settingsPatch.watchdog = form.watchdog;
    let settings = loaded.settings;
    if (Object.keys(settingsPatch).length > 0) {
      const r = await setPipelineSettings(settingsPatch, projectId);
      if (!r.ok) {
        setBusy(false);
        setError(r.error);
        return;
      }
      // Saved: a retry after a failed presets patch does not send these again.
      settings = r.settings;
      setLoaded({ ...loaded, settings });
    }
    const presetPatch: { implement?: string; review?: string; test?: string } = {};
    for (const kind of PRESET_KINDS) {
      const draft = form.presets[kind].trim();
      if (draft === shownPreset(loaded.presets, kind).trim()) continue;
      presetPatch[kind] = draft === loaded.presets.defaults[kind].trim() ? "" : draft;
    }
    let presets = loaded.presets;
    if (Object.keys(presetPatch).length > 0) {
      const r = await setBoardPresets(projectId, presetPatch);
      if (!r.ok) {
        setBusy(false);
        setError(r.error);
        return;
      }
      presets = r.presets;
    }
    setBusy(false);
    setLoaded({ settings, presets });
    setForm(pipelineFormOf(settings, presets));
    sheet.saved("pipeline");
  };

  /** P7a: drop this board's pipeline overrides; the form shows the global values again. */
  const overridden = PIPELINE_FIELDS.filter((f) => loaded?.settings.overridden?.includes(f) === true);
  const useDefault = async (): Promise<void> => {
    if (loaded === null) return;
    setBusy(true);
    const r = await setPipelineSettings({ reset: overridden }, projectId);
    setBusy(false);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    setLoaded({ ...loaded, settings: r.settings });
    setForm((f) => (f === null ? f : { ...pipelineFormOf(r.settings, loaded.presets), presets: f.presets }));
  };

  const setPreset = (kind: PresetKind, text: string): void => setForm((f) => (f === null ? f : { ...f, presets: { ...f.presets, [kind]: text } }));
  const off = form === null || busy;
  return (
    <Section
      title={PIPELINE_COPY.title}
      data-testid="board-pipeline-settings"
      data-settings-group="pipeline"
      actions={
        overridden.length === 0 ? undefined : (
          <button type="button" data-testid="pipeline-use-default" disabled={busy} onClick={() => void useDefault()} className="text-ui-sm text-text-muted hover:text-text disabled:opacity-50">
            {PIPELINE_COPY.useDefault}
          </button>
        )
      }
    >
      <Row label={AUTO_PIPELINE_COPY} labelId="pipeline-auto-label">
        <Switch data-testid="pipeline-auto" aria-labelledby="pipeline-auto-label" checked={form?.auto ?? false} disabled={off} onCheckedChange={(auto) => setForm((f) => (f === null ? f : { ...f, auto }))} />
      </Row>
      <Row label={UPDATE_FROM_MAIN_COPY} labelId="pipeline-update-from-main-label">
        <Switch
          data-testid="pipeline-update-from-main"
          aria-labelledby="pipeline-update-from-main-label"
          checked={form?.updateFromMain ?? false}
          disabled={off}
          onCheckedChange={(updateFromMain) => setForm((f) => (f === null ? f : { ...f, updateFromMain }))}
        />
      </Row>
      <Row label={PIPELINE_COPY.rounds} hint={PIPELINE_COPY.roundsHint}>
        <Stepper
          testId="pipeline-rounds"
          value={form?.rounds ?? null}
          min={AUTO_ROUNDS_MIN}
          max={AUTO_ROUNDS_MAX}
          unit={PIPELINE_COPY.roundsUnit}
          disabled={busy}
          fewer={PIPELINE_COPY.fewer}
          more={PIPELINE_COPY.more}
          onChange={(rounds) => setForm((f) => (f === null ? f : { ...f, rounds }))}
        />
      </Row>
      <div role="group" aria-label={PIPELINE_COPY.watchdog} data-slot="setting-row" className="flex flex-col gap-1.5 px-3.5 py-2.5">
        <span className="text-ui-base text-text">{PIPELINE_COPY.watchdog}</span>
        {WATCHDOG_FIELDS.map(({ key, label }) => (
          <div key={key} className="flex items-center gap-2">
            <label htmlFor={`pipeline-watchdog-${key}`} className="flex-1 text-ui-sm text-text-muted">
              {label}
            </label>
            <Input
              id={`pipeline-watchdog-${key}`}
              data-testid={`pipeline-watchdog-${key}`}
              type="number"
              inputMode="numeric"
              min={WATCHDOG_MIN_MIN}
              max={WATCHDOG_MIN_MAX}
              step={1}
              className="h-7 w-20 text-right text-ui-sm tabular-nums md:text-ui-sm"
              value={form?.watchdog[key] ?? ""}
              disabled={off}
              onChange={(e) => {
                const n = Number.parseInt(e.target.value, 10);
                if (!Number.isInteger(n)) return;
                setForm((f) => (f === null ? f : { ...f, watchdog: { ...f.watchdog, [key]: n } }));
              }}
            />
          </div>
        ))}
        <span className={HINT}>{PIPELINE_COPY.watchdogHint}</span>
      </div>
      {PRESET_KINDS.map((kind) => {
        const isDefault = loaded !== null && form !== null && form.presets[kind].trim() === loaded.presets.defaults[kind].trim();
        return (
          <BlockRow
            key={kind}
            label={`${PIPELINE_COPY.presets}: ${PRESET_LABEL[kind]}`}
            htmlFor={`pipeline-preset-${kind}`}
            aside={
              <button
                type="button"
                data-testid={`pipeline-preset-reset-${kind}`}
                disabled={off || isDefault}
                onClick={() => loaded !== null && setPreset(kind, loaded.presets.defaults[kind])}
                className="text-ui-sm text-text-muted hover:text-text disabled:pointer-events-none disabled:opacity-40"
              >
                {RESET_TO_DEFAULT_COPY}
              </button>
            }
          >
            <Textarea
              id={`pipeline-preset-${kind}`}
              data-testid={`pipeline-preset-${kind}`}
              className="max-h-48 min-h-20 overflow-auto font-mono text-ui-sm md:text-ui-sm"
              value={form?.presets[kind] ?? ""}
              placeholder={loaded?.presets.defaults[kind]}
              maxLength={PRESET_MAX_CHARS}
              disabled={off}
              onChange={(e) => setPreset(kind, e.target.value)}
            />
          </BlockRow>
        );
      })}
      <p className={`${HINT} px-3.5 pb-1`}>{PIPELINE_COPY.presetsHint}</p>
      <SaveRow error={error} testId="pipeline-save" disabled={off} onSave={() => void save()} />
    </Section>
  );
}
