import {
  BOARD_RULE_ACTIONS_MAX,
  BOARD_RULE_CONDITIONS_MAX,
  BOARD_RULE_NAME_MAX,
  BOARD_RULE_NEEDS_YOU_MINUTES_MAX,
  BOARD_RULE_REVIEW_VERDICTS,
  type BoardColumnDef,
  type BoardRule,
  type BoardRuleAction,
  type BoardRuleCondition,
  type BoardRuleTrigger,
  boardRulesInvalid,
  CARD_PRIORITY_LABELS,
  type CardType,
  RISK_LEVEL_LABELS,
} from "@aftermath/contracts";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Combobox } from "@/components/ui/combobox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Section } from "@/components/ui/section";
import { useBoardColumns } from "@/data/board-columns";
import { getBoardRules, setBoardRules } from "@/data/board-rules";
import { ConfirmDialog } from "../confirm-dialog";
import {
  ACTION_OPTIONS,
  ADD_CARD_COLUMN_COPY,
  AUTOMATIONS_COPY,
  CONDITION_OPTIONS,
  defaultAction,
  defaultCondition,
  defaultTrigger,
  LABEL_COPY,
  LABEL_OPTIONS,
  newRule,
  NOTIFY_COPY,
  NOTIFY_TARGETS,
  PRIORITY_OPTIONS,
  RISK_OPTIONS,
  RULE_COPY,
  ruleSummary,
  rulesInvalidCopy,
  TEST_RESULT_COPY,
  tidyRule,
  TRIGGER_OPTIONS,
  UNSUPPORTED_KIND_COPY,
  VERDICT_COPY,
} from "./automations-view";
import { CheckSwitch, HINT, MONO_FIELD, Row, useDirty } from "./rows";

/*
 * Automations (UI v3 BoardSettingsSheetSlack, P7f): the board's rules as "When … then …" rows,
 * each with its switch (saved at once) and a `…` menu (Edit, Delete); New rule; and the rule
 * builder, a page inside the pane as Workflow's column page is (name, When, optional If, Then).
 * Every save sends the whole list (`SetBoardRules`), checked first with `boardRulesInvalid`.
 */

type Page = { readonly kind: "list" } | { readonly kind: "rule"; readonly id: string } | { readonly kind: "new" };

export function AutomationsPane({ projectId, openWorkflow }: { projectId: string; openWorkflow?: () => void }) {
  const [page, setPage] = useState<Page>({ kind: "list" });
  const { columns } = useBoardColumns(projectId);
  const [rules, setRules] = useState<ReadonlyArray<BoardRule> | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void getBoardRules(projectId).then((r) => {
      if (!live) return;
      if (r === null) setError(AUTOMATIONS_COPY.loadFailed);
      else {
        setError(null);
        setRules(r);
      }
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  return (
    <>
      {page.kind === "list" || rules === null ? null : (
        <RulePage
          key={page.kind === "rule" ? page.id : "new"}
          projectId={projectId}
          columns={columns}
          rules={rules}
          editing={page.kind === "rule" ? page.id : null}
          onSaved={setRules}
          onDone={() => setPage({ kind: "list" })}
        />
      )}
      <div hidden={page.kind !== "list"} className="flex flex-col gap-7">
        <RuleList
          projectId={projectId}
          columns={columns}
          rules={rules}
          error={error}
          setError={setError}
          setRules={setRules}
          onOpen={(id) => setPage({ kind: "rule", id })}
          onAdd={() => setPage({ kind: "new" })}
        />
        <p data-testid="automations-workflow-note" className={`${HINT} flex items-center gap-2 px-1`}>
          {AUTOMATIONS_COPY.workflowNote}
          {openWorkflow === undefined ? null : (
            <button type="button" data-testid="automations-open-workflow" onClick={openWorkflow} className="text-text-muted underline-offset-2 hover:text-text hover:underline">
              {AUTOMATIONS_COPY.openWorkflow}
            </button>
          )}
        </p>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- the list

function RuleList({
  projectId,
  columns,
  rules,
  error,
  setError,
  setRules,
  onOpen,
  onAdd,
}: {
  projectId: string;
  columns: ReadonlyArray<BoardColumnDef>;
  rules: ReadonlyArray<BoardRule> | null;
  error: string | null;
  setError: (error: string | null) => void;
  setRules: (rules: ReadonlyArray<BoardRule>) => void;
  onOpen: (id: string) => void;
  onAdd: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<BoardRule | null>(null);

  /** Saves `next` at once; a refusal puts `rules` back. */
  const save = async (next: ReadonlyArray<BoardRule>): Promise<void> => {
    if (rules === null) return;
    const before = rules;
    setRules(next);
    setBusy(true);
    const r = await setBoardRules(projectId, next);
    setBusy(false);
    if (r.ok) {
      setError(null);
      setRules(r.rules);
    } else {
      setRules(before);
      setError(rulesInvalidCopy({ index: r.index ?? -1, message: r.error }, next, -1));
    }
  };

  return (
    <>
      <ConfirmDialog
        open={deleting !== null}
        title={AUTOMATIONS_COPY.deleteTitle}
        description={AUTOMATIONS_COPY.deleteDescription(deleting?.name ?? "")}
        confirmLabel={AUTOMATIONS_COPY.delete}
        danger
        testId="automation-rule-delete-dialog"
        onConfirm={() => {
          const gone = deleting;
          setDeleting(null);
          if (gone !== null && rules !== null) void save(rules.filter((r) => r.id !== gone.id));
        }}
        onCancel={() => setDeleting(null)}
      />
      <Section
        title={AUTOMATIONS_COPY.title}
        data-testid="automations-rules"
        actions={
          <Button type="button" size="sm" variant="outline" data-testid="automations-new-rule" disabled={rules === null} onClick={onAdd}>
            <Icon name="add" aria-hidden="true" />
            {AUTOMATIONS_COPY.newRule}
          </Button>
        }
      >
        {rules !== null && rules.length === 0 ? (
          <p data-testid="automations-empty" className={`${HINT} px-3.5 py-3`}>
            {AUTOMATIONS_COPY.empty}
          </p>
        ) : null}
        {(rules ?? []).map((rule) => {
          const s = ruleSummary(rule, columns);
          return (
            <div
              key={rule.id}
              data-slot="setting-row"
              data-testid="automation-rule"
              data-rule-id={rule.id}
              data-enabled={rule.enabled}
              className="flex min-h-14 items-center gap-3 px-3.5 py-2.5"
            >
              <button
                type="button"
                data-testid="automation-rule-open"
                onClick={() => onOpen(rule.id)}
                className="flex min-w-0 flex-1 flex-col gap-0.5 text-left outline-none focus-visible:underline"
              >
                <span data-testid="automation-rule-name" className="truncate text-ui-base font-medium text-text">
                  {rule.name}
                </span>
                <span data-testid="automation-rule-summary" className="flex min-w-0 items-center gap-1.5 text-ui-sm">
                  <span className="shrink-0 text-text-muted">{AUTOMATIONS_COPY.when}</span>
                  <span className="truncate text-text">{s.when}</span>
                  <Icon name="arrowRight" size="sm" className="shrink-0 text-text-muted" aria-hidden="true" />
                  <span className="shrink-0 text-text-muted">{AUTOMATIONS_COPY.thenWord}</span>
                  <span className="truncate text-text">{s.actions}</span>
                </span>
              </button>
              <CheckSwitch
                data-testid="automation-rule-toggle"
                aria-label={AUTOMATIONS_COPY.toggle(rule.name)}
                checked={rule.enabled}
                disabled={busy}
                onChange={(enabled) => void save((rules ?? []).map((r) => (r.id === rule.id ? { ...r, enabled } : r)))}
              />
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" size="icon-xs" variant="ghost" data-testid="automation-rule-menu" aria-label={AUTOMATIONS_COPY.menu} disabled={busy}>
                    <Icon name="more" aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem data-testid="automation-rule-edit" onSelect={() => onOpen(rule.id)}>
                    <Icon name="edit" aria-hidden="true" />
                    {AUTOMATIONS_COPY.edit}
                  </DropdownMenuItem>
                  <DropdownMenuItem data-testid="automation-rule-delete" variant="destructive" onSelect={() => setDeleting(rule)}>
                    <Icon name="delete" aria-hidden="true" />
                    {AUTOMATIONS_COPY.delete}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          );
        })}
        {error === null ? null : (
          <p role="alert" data-testid="automations-error" className="px-3.5 py-2.5 text-ui-sm text-danger">
            {error}
          </p>
        )}
      </Section>
    </>
  );
}

// ---------------------------------------------------------------- the rule builder

const newRuleId = (): string => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `rule-${Date.now().toString(36)}`);

/** A combobox over `options` (searchable past six); a stored value the builder does not offer stays shown, disabled. */
function Choice<T extends string>({
  testId,
  label,
  value,
  options,
  onChange,
}: {
  testId: string;
  label: string;
  value: T;
  options: ReadonlyArray<{ readonly value: T; readonly label: string }>;
  onChange: (value: T) => void;
}) {
  const offered = options.some((o) => o.value === value);
  return (
    <Combobox
      data-testid={testId}
      aria-label={label}
      size="sm"
      className="w-full max-w-60"
      searchable={options.length > 6}
      value={value}
      options={[
        ...(offered ? [] : [{ value, label: UNSUPPORTED_KIND_COPY[value] ?? value, disabled: true }]),
        ...options.map((o) => ({ value: o.value, label: o.label, testId: `${testId}-option` })),
      ]}
      onValueChange={(v) => onChange(v as T)}
    />
  );
}

const columnOptions = (columns: ReadonlyArray<BoardColumnDef>) => columns.map((c) => ({ value: c.id, label: c.name }));
const labelOptions = LABEL_OPTIONS.map((l) => ({ value: l, label: LABEL_COPY[l] }));

function RulePage({
  projectId,
  columns,
  rules,
  editing,
  onSaved,
  onDone,
}: {
  projectId: string;
  columns: ReadonlyArray<BoardColumnDef>;
  rules: ReadonlyArray<BoardRule>;
  editing: string | null;
  onSaved: (rules: ReadonlyArray<BoardRule>) => void;
  onDone: () => void;
}) {
  const original = editing === null ? undefined : rules.find((r) => r.id === editing);
  const [initial] = useState<BoardRule>(() => original ?? newRule(newRuleId(), columns));
  const [draft, setDraft] = useState<BoardRule>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useDirty("rule", JSON.stringify(initial) !== JSON.stringify(draft));

  const set = (patch: Partial<BoardRule>): void => {
    setError(null);
    setDraft((d) => ({ ...d, ...patch }));
  };
  const conditions = draft.conditions ?? [];
  const setCondition = (i: number, c: BoardRuleCondition): void => set({ conditions: conditions.map((x, j) => (j === i ? c : x)) });
  const setAction = (i: number, a: BoardRuleAction): void => set({ actions: draft.actions.map((x, j) => (j === i ? a : x)) });

  const save = async (): Promise<void> => {
    const rule = tidyRule(draft);
    const index = original === undefined ? rules.length : rules.findIndex((r) => r.id === original.id);
    const list = original === undefined ? [...rules, rule] : rules.map((r) => (r.id === original.id ? rule : r));
    const invalid = boardRulesInvalid(list, columns);
    if (invalid !== null) {
      setError(rulesInvalidCopy(invalid, list, index));
      return;
    }
    setBusy(true);
    const r = await setBoardRules(projectId, list);
    setBusy(false);
    if (!r.ok) {
      setError(rulesInvalidCopy({ index: r.index ?? -1, message: r.error }, list, index));
      return;
    }
    onSaved(r.rules);
    onDone();
  };

  return (
    <div data-testid="automation-rule-page" className="flex min-h-full flex-col gap-6">
      <nav aria-label="Breadcrumb" className="flex items-center gap-2 text-ui-base">
        <button type="button" data-testid="rule-back" onClick={onDone} className="text-text-muted hover:text-text">
          {RULE_COPY.automations}
        </button>
        <Icon name="chevronRight" size="sm" className="text-text-muted" aria-hidden="true" />
        <span data-testid="rule-crumb" className="truncate font-medium text-text">
          {original === undefined ? RULE_COPY.newRule : original.name}
        </span>
      </nav>

      <Section title={RULE_COPY.rule}>
        <Row label={RULE_COPY.name}>
          <Input
            data-testid="rule-name"
            aria-label={RULE_COPY.name}
            className="h-8 w-72 text-ui-base"
            value={draft.name}
            maxLength={BOARD_RULE_NAME_MAX}
            placeholder={RULE_COPY.namePlaceholder}
            autoFocus={original === undefined}
            onChange={(e) => set({ name: e.target.value })}
          />
        </Row>
      </Section>

      <Section title={RULE_COPY.when} data-testid="rule-when">
        <Row label={<Choice testId="rule-trigger" label={RULE_COPY.when} value={draft.trigger.kind} options={TRIGGER_OPTIONS.map((o) => ({ value: o.kind, label: o.label }))} onChange={(kind) => set({ trigger: defaultTrigger(kind, columns) })} />}>
          <TriggerParams trigger={draft.trigger} columns={columns} onChange={(trigger) => set({ trigger })} />
        </Row>
        {draft.trigger.kind === "schedule" ? <p className={`${HINT} px-3.5 pb-2.5`}>{RULE_COPY.cronHint}</p> : null}
      </Section>

      <Section
        title={RULE_COPY.if}
        description={RULE_COPY.ifHint}
        data-testid="rule-conditions"
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="rule-add-condition"
            disabled={conditions.length >= BOARD_RULE_CONDITIONS_MAX}
            onClick={() => set({ conditions: [...conditions, defaultCondition("label", columns)] })}
          >
            <Icon name="add" aria-hidden="true" />
            {RULE_COPY.addCondition}
          </Button>
        }
        grouped={conditions.length > 0}
      >
        {conditions.map((c, i) => (
          <Row
            // Conditions have no id; their place is their identity while the page is open.
            key={i}
            label={
              <span className="flex items-center gap-2">
                {i === 0 ? null : <span className="text-ui-sm text-text-muted">{RULE_COPY.and}</span>}
                <Choice
                  testId="rule-condition-kind"
                  label={RULE_COPY.if}
                  value={c.kind}
                  options={CONDITION_OPTIONS.map((o) => ({ value: o.kind, label: o.label }))}
                  onChange={(kind) => setCondition(i, defaultCondition(kind, columns))}
                />
              </span>
            }
          >
            <ConditionParams condition={c} columns={columns} onChange={(next) => setCondition(i, next)} />
            <RemoveButton testId="rule-condition-remove" onClick={() => set({ conditions: conditions.filter((_, j) => j !== i) })} />
          </Row>
        ))}
      </Section>

      <Section
        title={RULE_COPY.thenTitle}
        data-testid="rule-actions"
        actions={
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="rule-add-action"
            disabled={draft.actions.length >= BOARD_RULE_ACTIONS_MAX}
            onClick={() => set({ actions: [...draft.actions, defaultAction("notify", columns)] })}
          >
            <Icon name="add" aria-hidden="true" />
            {RULE_COPY.addAction}
          </Button>
        }
      >
        {draft.actions.map((a, i) => (
          <Row
            key={i}
            label={
              <span className="flex items-center gap-2">
                {i === 0 ? null : <span className="text-ui-sm text-text-muted">{RULE_COPY.and}</span>}
                <Choice
                  testId="rule-action-kind"
                  label={RULE_COPY.thenTitle}
                  value={a.kind}
                  options={ACTION_OPTIONS.map((o) => ({ value: o.kind, label: o.label }))}
                  onChange={(kind) => setAction(i, defaultAction(kind, columns))}
                />
              </span>
            }
          >
            <ActionParams action={a} columns={columns} onChange={(next) => setAction(i, next)} />
            <RemoveButton
              testId="rule-action-remove"
              disabled={draft.actions.length <= 1}
              onClick={() => set({ actions: draft.actions.filter((_, j) => j !== i) })}
            />
          </Row>
        ))}
      </Section>

      <div className="mt-auto flex items-center gap-2">
        <div className="min-w-0 flex-1">
          {error === null ? null : (
            <p role="alert" data-testid="rule-error" className="text-right text-ui-sm text-danger">
              {error}
            </p>
          )}
        </div>
        <Button type="button" size="sm" variant="outline" data-testid="rule-cancel" onClick={onDone}>
          {RULE_COPY.cancel}
        </Button>
        <Button type="button" size="sm" data-testid="rule-save" disabled={busy} onClick={() => void save()}>
          {original === undefined ? RULE_COPY.create : RULE_COPY.save}
        </Button>
      </div>
    </div>
  );
}

function RemoveButton({ testId, disabled = false, onClick }: { testId: string; disabled?: boolean; onClick: () => void }) {
  return (
    <Button type="button" size="icon-xs" variant="ghost" data-testid={testId} aria-label={RULE_COPY.remove} title={RULE_COPY.remove} disabled={disabled} onClick={onClick}>
      <Icon name="close" aria-hidden="true" />
    </Button>
  );
}

function TriggerParams({
  trigger: t,
  columns,
  onChange,
}: {
  trigger: BoardRuleTrigger;
  columns: ReadonlyArray<BoardColumnDef>;
  onChange: (t: BoardRuleTrigger) => void;
}) {
  switch (t.kind) {
    case "enters-column":
    case "leaves-column":
      return <Choice testId="rule-trigger-column" label={RULE_COPY.column} value={t.columnId} options={columnOptions(columns)} onChange={(columnId) => onChange({ ...t, columnId })} />;
    case "review-result":
      return (
        <Choice
          testId="rule-trigger-verdict"
          label={RULE_COPY.verdict}
          value={t.verdict}
          options={BOARD_RULE_REVIEW_VERDICTS.map((v) => ({ value: v, label: VERDICT_COPY[v] }))}
          onChange={(verdict) => onChange({ ...t, verdict })}
        />
      );
    case "tests":
      return (
        <Choice
          testId="rule-trigger-result"
          label={RULE_COPY.result}
          value={t.result ?? "either"}
          options={[
            { value: "fail", label: TEST_RESULT_COPY.fail },
            { value: "pass", label: TEST_RESULT_COPY.pass },
            { value: "either", label: RULE_COPY.either },
          ]}
          onChange={(result) => onChange(result === "either" ? { kind: "tests" } : { kind: "tests", result })}
        />
      );
    case "needs-you":
      return (
        <span className="flex items-center gap-1.5">
          <Input
            data-testid="rule-trigger-minutes"
            aria-label={RULE_COPY.minutes}
            type="number"
            inputMode="numeric"
            min={1}
            max={BOARD_RULE_NEEDS_YOU_MINUTES_MAX}
            step={1}
            className="h-8 w-20 text-right text-ui-sm tabular-nums md:text-ui-sm"
            value={t.minutes}
            onChange={(e) => {
              const minutes = Number.parseInt(e.target.value, 10);
              if (Number.isInteger(minutes)) onChange({ ...t, minutes });
            }}
          />
          <span className={HINT}>min</span>
        </span>
      );
    case "label-added":
      return <Choice testId="rule-trigger-label" label={RULE_COPY.label} value={t.label} options={labelOptions} onChange={(label) => onChange({ ...t, label })} />;
    case "schedule":
      return (
        <span className="flex items-center gap-1.5">
          <Input
            data-testid="rule-trigger-cron"
            aria-label={RULE_COPY.cron}
            className={`${MONO_FIELD} w-36`}
            value={t.cron}
            onChange={(e) => onChange({ ...t, cron: e.target.value })}
          />
          <Input
            data-testid="rule-trigger-timezone"
            aria-label={RULE_COPY.timeZone}
            className={`${MONO_FIELD} w-40`}
            value={t.timeZone}
            onChange={(e) => onChange({ ...t, timeZone: e.target.value })}
          />
        </span>
      );
    case "agent-finished":
    case "merged":
    case "main-red":
      return null;
  }
}

function ConditionParams({
  condition: c,
  columns,
  onChange,
}: {
  condition: BoardRuleCondition;
  columns: ReadonlyArray<BoardColumnDef>;
  onChange: (c: BoardRuleCondition) => void;
}) {
  switch (c.kind) {
    case "label":
      return <Choice testId="rule-condition-value" label={RULE_COPY.label} value={c.label} options={labelOptions} onChange={(label) => onChange({ ...c, label })} />;
    case "priority":
      return (
        <Choice
          testId="rule-condition-value"
          label="Priority"
          value={c.priority}
          options={PRIORITY_OPTIONS.map((p) => ({ value: p, label: CARD_PRIORITY_LABELS[p] }))}
          onChange={(priority) => onChange({ ...c, priority })}
        />
      );
    case "risk":
      return (
        <Choice
          testId="rule-condition-value"
          label="Risk"
          value={c.level}
          options={RISK_OPTIONS.map((r) => ({ value: r, label: RISK_LEVEL_LABELS[r] }))}
          onChange={(level) => onChange({ ...c, level })}
        />
      );
    case "column":
      return <Choice testId="rule-condition-value" label={RULE_COPY.column} value={c.columnId} options={columnOptions(columns)} onChange={(columnId) => onChange({ ...c, columnId })} />;
    case "lines-changed":
      return <span className={HINT}>{c.over}</span>;
  }
}

function ActionParams({
  action: a,
  columns,
  onChange,
}: {
  action: BoardRuleAction;
  columns: ReadonlyArray<BoardColumnDef>;
  onChange: (a: BoardRuleAction) => void;
}) {
  switch (a.kind) {
    case "move":
      return <Choice testId="rule-action-column" label={RULE_COPY.column} value={a.columnId} options={columnOptions(columns)} onChange={(columnId) => onChange({ ...a, columnId })} />;
    case "add-label":
      return <Choice testId="rule-action-label" label={RULE_COPY.label} value={a.label} options={labelOptions} onChange={(label) => onChange({ ...a, label })} />;
    case "notify":
      return (
        <Choice
          testId="rule-action-notify"
          label={RULE_COPY.to}
          value={a.to}
          options={NOTIFY_TARGETS.map((to) => ({ value: to, label: NOTIFY_COPY[to] }))}
          onChange={(to) => onChange({ kind: "notify", to })}
        />
      );
    case "add-card":
      return (
        <span className="flex items-center gap-1.5">
          <Input
            data-testid="rule-action-card-title"
            aria-label={RULE_COPY.cardTitle}
            placeholder={RULE_COPY.cardTitle}
            className="h-8 w-48 text-ui-sm md:text-ui-sm"
            value={a.title}
            onChange={(e) => onChange({ ...a, title: e.target.value })}
          />
          <Choice
            testId="rule-action-card-column"
            label={RULE_COPY.cardColumn}
            value={a.column}
            options={(["todo", "backlog"] as const).map((c) => ({ value: c, label: ADD_CARD_COLUMN_COPY[c] }))}
            onChange={(column) => onChange({ ...a, column })}
          />
          <Choice<CardType | "">
            testId="rule-action-card-label"
            label={RULE_COPY.label}
            value={a.label ?? ""}
            options={[{ value: "", label: RULE_COPY.noLabel }, ...labelOptions]}
            onChange={(label) => {
              const { label: _label, ...rest } = a;
              onChange(label === "" ? rest : { ...rest, label });
            }}
          />
        </span>
      );
    case "run-column-action":
    case "ask-owner":
    case "update-from-main":
      return null;
  }
}
