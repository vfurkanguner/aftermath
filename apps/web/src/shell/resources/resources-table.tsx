import type { ResourceGroup, ResourceProcess } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { agentLogoId } from "@/components/agent-logo";
import { BrandLogo } from "@/components/brand-logo";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusDot } from "@/components/ui/status";
import { cn } from "@/lib/utils";
import { canReveal, revealGroup, stopGroup } from "./resource-actions";
import { type Sort, type SortKey, formatBytes, formatCpu, groupActions, nextSort, sortedProcesses, tableRows } from "./resources-model";

/*
 * The Resources tab's tree table: Name / CPU / Mem, sortable (Mem first), the app on its own and
 * every other owner under its workspace; each group opens to its processes. Agent and test rows
 * can Stop (the board's or chat's own stop) and Reveal (their card or chat); an orphan says so and
 * can Stop. 32 px rows, the same 16 px sides as the rest of the popover.
 */

const ROW = "group/row flex h-8 items-center gap-2 px-4 text-ui-sm";
const NUM = "w-14 shrink-0 text-right font-mono text-ui-xs tabular-nums";
/** One nesting step. */
const INDENT = 16;

function Caret({ open, onToggle, label }: { readonly open: boolean; readonly onToggle: () => void; readonly label: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={`${open ? "Collapse" : "Expand"} ${label}`}
      onClick={onToggle}
      className="inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded-sm text-text-muted outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60"
    >
      <Icon name={open ? "chevronDown" : "chevronRight"} size="sm" />
    </button>
  );
}

/** A spacer where a row has no caret, so names line up. */
const NoCaret = () => <span aria-hidden="true" className="size-4 shrink-0" />;

function Row({
  depth,
  lead,
  name,
  cpu,
  rssBytes,
  actions,
  testId,
}: {
  readonly depth: number;
  readonly lead: ReactNode;
  readonly name: ReactNode;
  readonly cpu: number;
  readonly rssBytes: number;
  readonly actions?: ReactNode;
  readonly testId?: string;
}) {
  return (
    <div role="row" data-testid={testId} className={cn(ROW, "hover:bg-surface")} style={{ paddingLeft: 16 + depth * INDENT }}>
      {lead}
      <span role="cell" className="flex min-w-0 flex-1 items-center gap-2 truncate text-text">
        {name}
      </span>
      {actions === undefined ? null : (
        <span className="flex shrink-0 items-center gap-1 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100">{actions}</span>
      )}
      <span role="cell" className={cn(NUM, "text-text-muted")}>
        {formatCpu(cpu)}
      </span>
      <span role="cell" className={cn(NUM, "w-16 text-text")}>
        {formatBytes(rssBytes)}
      </span>
    </div>
  );
}

function GroupMark({ group }: { readonly group: ResourceGroup }) {
  if (group.kind === "agent" && group.agent !== null) return <BrandLogo id={agentLogoId(group.agent)} size="sm" />;
  if (group.kind === "terminal") return <StatusDot tone="success" className="size-1.5" />;
  if (group.kind === "test") return <Icon name="test" size="sm" className="text-text-muted" />;
  if (group.kind === "orphan") return <Icon name="warning" size="sm" className="text-warn" />;
  return null;
}

/** Stop and Reveal for a group row, when it has them. */
export function GroupActions({ group, onDone }: { readonly group: ResourceGroup; readonly onDone: () => void }) {
  const { stop } = groupActions(group);
  const [stopping, setStopping] = useState(false);
  const reveal = canReveal(group);
  if (stop === null && !reveal) return null;
  return (
    <>
      {reveal ? (
        <Button variant="ghost" size="xs" data-testid={`resources-reveal-${group.id}`} onClick={() => revealGroup(group)}>
          {group.kind === "terminal" ? "Open" : "Reveal"}
        </Button>
      ) : null}
      {stop === null ? null : (
        <Button
          variant="ghost"
          size="xs"
          data-testid={`resources-stop-${group.id}`}
          disabled={stopping}
          onClick={() => {
            setStopping(true);
            void stopGroup(group).finally(() => {
              setStopping(false);
              onDone();
            });
          }}
        >
          {group.kind === "terminal" ? "Close" : "Stop"}
        </Button>
      )}
    </>
  );
}

function ProcessRows({ processes, depth, sort }: { readonly processes: ReadonlyArray<ResourceProcess>; readonly depth: number; readonly sort: Sort }) {
  return (
    <>
      {sortedProcesses(processes, sort).map((p) => (
        <Row
          key={p.pid}
          depth={depth}
          lead={<NoCaret />}
          name={
            <span className="truncate text-text-muted">
              {p.name} <span className="font-mono text-ui-xs">{p.pid}</span>
            </span>
          }
          cpu={p.cpu}
          rssBytes={p.rssBytes}
        />
      ))}
    </>
  );
}

function GroupRow({
  group,
  depth,
  sort,
  open,
  onToggle,
  onChanged,
}: {
  readonly group: ResourceGroup;
  readonly depth: number;
  readonly sort: Sort;
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onChanged: () => void;
}) {
  return (
    <>
      <Row
        testId={`resources-row-${group.id}`}
        depth={depth}
        lead={group.processes.length > 0 ? <Caret open={open} onToggle={onToggle} label={group.label} /> : <NoCaret />}
        name={
          <>
            <GroupMark group={group} />
            <span className="truncate">{group.label}</span>
            {group.kind === "orphan" ? (
              <Badge variant="outline" data-testid={`resources-orphan-${group.id}`}>
                Orphan
              </Badge>
            ) : null}
          </>
        }
        cpu={group.cpu}
        rssBytes={group.rssBytes}
        actions={<GroupActions group={group} onDone={onChanged} />}
      />
      {open ? <ProcessRows processes={group.processes} depth={depth + 1} sort={sort} /> : null}
    </>
  );
}

function HeaderCell({ label, sortKey, sort, onSort, className }: { readonly label: string; readonly sortKey: SortKey; readonly sort: Sort; readonly onSort: (k: SortKey) => void; readonly className?: string }) {
  const active = sort.key === sortKey;
  return (
    <button
      type="button"
      role="columnheader"
      aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}
      data-testid={`resources-sort-${sortKey}`}
      onClick={() => onSort(sortKey)}
      className={cn("inline-flex cursor-pointer items-center gap-1 rounded-sm outline-none hover:text-text focus-visible:ring-2 focus-visible:ring-ring/60", active && "text-text", className)}
    >
      {active ? <Icon name={sort.desc ? "arrowDown" : "arrowUp"} size="sm" /> : null}
      {label}
    </button>
  );
}

export function ResourcesTable({ groups, onChanged }: { readonly groups: ReadonlyArray<ResourceGroup>; readonly onChanged: () => void }) {
  const [sort, setSort] = useState<Sort>({ key: "mem", desc: true });
  // Workspaces start open, groups closed (the reference: "~" open, "Orca" closed).
  const [toggled, setToggled] = useState<ReadonlySet<string>>(new Set());
  const isOpen = (id: string, byDefault: boolean): boolean => (toggled.has(id) ? !byDefault : byDefault);
  const toggle = (id: string) =>
    setToggled((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const onSort = (key: SortKey) => setSort((s) => nextSort(s, key));
  const rows = tableRows(groups, sort);
  return (
    <div role="table" aria-label="Processes" data-testid="resources-table" className="flex min-h-0 flex-col">
      <div role="row" className="flex h-9 items-center gap-2 border-y border-border px-4 text-ui-sm text-text-muted">
        <span className="flex flex-1">
          <HeaderCell label="Name" sortKey="name" sort={sort} onSort={onSort} />
        </span>
        <HeaderCell label="CPU" sortKey="cpu" sort={sort} onSort={onSort} className="w-14 justify-end" />
        <HeaderCell label="Mem" sortKey="mem" sort={sort} onSort={onSort} className="w-16 justify-end" />
      </div>
      <div role="rowgroup" className="min-h-0 flex-1 overflow-y-auto py-1">
        {rows.length === 0 ? <p className="px-4 py-3 text-ui-sm text-text-muted">Nothing sampled yet.</p> : null}
        {rows.map((r) =>
          r.type === "group" ? (
            <GroupRow key={r.id} group={r.group} depth={0} sort={sort} open={isOpen(r.id, false)} onToggle={() => toggle(r.id)} onChanged={onChanged} />
          ) : (
            <div key={r.id} role="presentation">
              <Row
                testId={`resources-row-${r.id}`}
                depth={0}
                lead={<Caret open={isOpen(r.id, true)} onToggle={() => toggle(r.id)} label={r.label} />}
                name={<span className="truncate">{r.label}</span>}
                cpu={r.cpu}
                rssBytes={r.rssBytes}
              />
              {isOpen(r.id, true)
                ? r.groups.map((g) => (
                    <GroupRow key={g.id} group={g} depth={1} sort={sort} open={isOpen(g.id, false)} onToggle={() => toggle(g.id)} onChanged={onChanged} />
                  ))
                : null}
            </div>
          ),
        )}
      </div>
    </div>
  );
}
