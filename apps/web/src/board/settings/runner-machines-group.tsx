import {
  type ColumnPlacement,
  type Machine,
  PLACEMENT_COLUMNS,
  PLACEMENT_COPY,
  PLACEMENT_NEEDS,
  PLACEMENT_SCOPES,
  type PlacementColumn,
  type PlacementScope,
  type ProjectPlacement,
  RUNNER_OSES,
} from "@aftermath/contracts";
import { Effect, Stream } from "effect";
import { useEffect, useState } from "react";
import { Section } from "@/components/ui/section";
import { actionErrorCopy, getMergeSettings } from "@/data/board";
import { call, onConnected } from "@/data/connection";
import { columnView, withMachine, withNeed, withOs } from "./placement-view";
import { BlockRow, CheckBox, HINT, NATIVE_SELECT, SavedMark, useSavedFlash } from "./rows";

/*
 * Runner machines (AFT-627): per column, which machines may run it and what it needs; under each,
 * every machine this Mac can use with whether it qualifies and, when not, why. A requirement no
 * machine meets says so. Each change saves at once. AFT-629: under them, each of the project's
 * merge checks follows "Merge checks" or is placed on its own.
 */

/** A check's scope select's value when it has no placement of its own. */
const FOLLOW = "follow";

export function RunnerMachinesGroup({ projectId }: { projectId: string }) {
  const saved = useSavedFlash();
  const [placement, setPlacement] = useState<ProjectPlacement | null>(null);
  const [machines, setMachines] = useState<readonly Machine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [checks, setChecks] = useState<readonly string[]>([]);

  useEffect(() => {
    let live = true;
    void getMergeSettings(projectId).then((s) => {
      if (live && s !== null) setChecks(s.checks);
    });
    return () => {
      live = false;
    };
  }, [projectId]);

  useEffect(() => {
    let live = true;
    void call((c) => c.GetProjectPlacement({ projectId })).then((r) => {
      if (!live) return;
      if (r.ok) setPlacement(r.value);
      else setError(actionErrorCopy(r.error));
    });
    return () => {
      live = false;
    };
  }, [projectId]);
  // The Machines list is this Mac's own (a remote window has none: the rows then stay empty).
  useEffect(() => onConnected((client) => Stream.runForEach(client.WatchMachines({}), (list) => Effect.sync(() => setMachines(list))).pipe(Effect.ignore)), []);

  const save = (column: PlacementColumn, next: ColumnPlacement) => {
    setPlacement((p) => (p === null ? p : { ...p, [column]: next }));
    void call((c) => c.SetProjectPlacement({ projectId, column, placement: next })).then((r) => {
      if (r.ok) {
        setPlacement(r.value);
        setError(null);
        saved.flash();
      } else setError(actionErrorCopy(r.error));
    });
  };

  const saveCheck = (check: string, next: ColumnPlacement | null) => {
    void call((c) => c.SetMergeCheckPlacement({ projectId, check, placement: next })).then((r) => {
      if (r.ok) {
        setPlacement(r.value);
        setError(null);
        saved.flash();
      } else setError(actionErrorCopy(r.error));
    });
  };

  return (
    <Section
      title={PLACEMENT_COPY.title}
      data-testid="board-runner-machines"
      data-settings-group="runner-machines"
      actions={<SavedMark shown={saved.shown} testId="runner-machines-saved" />}
    >
      <p className={`px-3.5 pt-2.5 ${HINT}`}>{PLACEMENT_COPY.note}</p>
      {placement === null
        ? null
        : PLACEMENT_COLUMNS.map((column) => (
            <ColumnRow key={column} column={column} placement={placement[column]} machines={machines} onChange={(next) => save(column, next)} />
          ))}
      {placement === null || checks.length === 0 ? null : (
        <div data-testid="runner-merge-checks">
          <p className="px-3.5 pt-2.5 text-ui-sm font-medium text-text">{PLACEMENT_COPY.checks.title}</p>
          <p className={`px-3.5 ${HINT}`}>{PLACEMENT_COPY.checks.note}</p>
          {checks.map((check, i) => (
            <CheckRow
              key={check}
              index={i}
              check={check}
              own={placement.mergeChecks !== undefined && Object.hasOwn(placement.mergeChecks, check) ? placement.mergeChecks[check] : undefined}
              merge={placement.merge}
              machines={machines}
              onChange={(next) => saveCheck(check, next)}
            />
          ))}
        </div>
      )}
      {error === null ? null : (
        <p role="alert" className="px-3.5 py-2.5 text-ui-sm text-danger">
          {error}
        </p>
      )}
    </Section>
  );
}

function ColumnRow({
  column,
  placement,
  machines,
  onChange,
}: {
  column: PlacementColumn;
  placement: ColumnPlacement;
  machines: readonly Machine[];
  onChange: (next: ColumnPlacement) => void;
}) {
  const id = `runner-${column}`;
  return (
    <BlockRow
      testId={`runner-column-${column}`}
      label={PLACEMENT_COPY.columns[column]}
      htmlFor={`${id}-scope`}
      aside={
        <select
          id={`${id}-scope`}
          data-testid={`runner-scope-${column}`}
          value={placement.scope}
          className={NATIVE_SELECT}
          onChange={(e) => onChange({ ...placement, scope: e.target.value as PlacementScope })}
        >
          {PLACEMENT_SCOPES.map((s) => (
            <option key={s} value={s}>
              {PLACEMENT_COPY.scopes[s]}
            </option>
          ))}
        </select>
      }
    >
      <PlacementBody testKey={column} placement={placement} machines={machines} onChange={onChange} />
    </BlockRow>
  );
}

/** AFT-629: one merge check: follows "Merge checks" (`own` undefined), or placed on its own. */
function CheckRow({
  index,
  check,
  own,
  merge,
  machines,
  onChange,
}: {
  index: number;
  check: string;
  own: ColumnPlacement | undefined;
  merge: ColumnPlacement;
  machines: readonly Machine[];
  onChange: (next: ColumnPlacement | null) => void;
}) {
  const id = `runner-check-${index}`;
  return (
    <BlockRow
      testId="runner-merge-check"
      label={check}
      htmlFor={`${id}-scope`}
      aside={
        <select
          id={`${id}-scope`}
          data-testid="runner-check-scope"
          data-check={check}
          value={own?.scope ?? FOLLOW}
          className={NATIVE_SELECT}
          onChange={(e) => onChange(e.target.value === FOLLOW ? null : { ...(own ?? merge), scope: e.target.value as PlacementScope })}
        >
          <option value={FOLLOW}>{PLACEMENT_COPY.checks.follow}</option>
          {PLACEMENT_SCOPES.map((s) => (
            <option key={s} value={s}>
              {PLACEMENT_COPY.scopes[s]}
            </option>
          ))}
        </select>
      }
    >
      {own === undefined ? null : <PlacementBody testKey={`check-${index}`} placement={own} machines={machines} onChange={onChange} />}
    </BlockRow>
  );
}

/** A placement's machines, OSes and needs, and which machines qualify. */
function PlacementBody({
  testKey,
  placement,
  machines,
  onChange,
}: {
  testKey: string;
  placement: ColumnPlacement;
  machines: readonly Machine[];
  onChange: (next: ColumnPlacement) => void;
}) {
  const view = columnView(placement, machines);
  const others = machines.filter((m) => m.connected && m.kind !== "this-mac");
  return (
    <>
      {placement.scope === "chosen" ? (
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {others.map((m) => (
            <Check key={m.id} testId={`runner-machine-${testKey}`} label={m.name} checked={placement.machineIds.includes(m.id)} onChange={(on) => onChange(withMachine(placement, m.id, on))} />
          ))}
        </div>
      ) : null}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        {RUNNER_OSES.map((os) => (
          <Check key={os} testId={`runner-os-${testKey}`} value={os} label={PLACEMENT_COPY.oses[os]} checked={placement.os.includes(os)} onChange={(on) => onChange(withOs(placement, os, on))} />
        ))}
        {PLACEMENT_NEEDS.map((need) => (
          <Check key={need} testId={`runner-need-${testKey}`} value={need} label={PLACEMENT_COPY.needs[need]} checked={placement.needs.includes(need)} onChange={(on) => onChange(withNeed(placement, need, on))} />
        ))}
      </div>
      {view.unmet && machines.length > 0 ? (
        <p data-testid={`runner-unmet-${testKey}`} role="status" className="text-ui-sm text-warn">
          {PLACEMENT_COPY.noneQualifies}
        </p>
      ) : null}
      <ul className="flex flex-col gap-0.5">
        {view.rows.map((r) => (
          <li key={r.machineId} data-testid={`runner-qualification-${testKey}`} data-machine-id={r.machineId} data-qualifies={r.qualifies} className="text-ui-sm">
            <span className="text-text">{r.name}</span>
            <span className={r.qualifies ? "text-success" : "text-text-muted"}> · {r.qualifies ? PLACEMENT_COPY.qualifies : r.reasons.join("; ")}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

function Check({ testId, value, label, checked, onChange }: { testId: string; value?: string; label: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex cursor-pointer items-center gap-1 text-ui-sm text-text">
      <CheckBox data-testid={testId} data-value={value} checked={checked} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}
