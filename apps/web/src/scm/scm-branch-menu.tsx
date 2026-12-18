import type { ScmBranch } from "@aftermath/contracts";
import type { ReactElement } from "react";
import { Combobox } from "@/components/ui/combobox";
import { Icon } from "@/components/ui/icon";

/*
 * The branch picker (UI v3, GitSlack: the Git page header's branch chip): a searchable list of the
 * local branches, the current one checked, its upstream on the right. A name that matches no
 * branch offers "Create branch …" (created and checked out). UI 11: branches in violet.
 */
export function ScmBranchMenu({
  branches,
  loading,
  busy,
  open,
  onOpenChange,
  onSwitch,
  trigger,
}: {
  readonly branches: ReadonlyArray<ScmBranch>;
  /** The list is still loading (the first open). */
  readonly loading: boolean;
  readonly busy: boolean;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSwitch: (branch: string, create: boolean) => void;
  /** The header chip's caret button. */
  readonly trigger: ReactElement;
}) {
  const current = branches.find((b) => b.current)?.name ?? null;
  return (
    <Combobox
      aria-label="Branches"
      trigger={trigger}
      open={open}
      onOpenChange={onOpenChange}
      align="end"
      contentClassName="w-80"
      contentTestId="scm-branch-menu"
      inputTestId="scm-branch-new"
      searchPlaceholder="Find or create a branch…"
      emptyText="No branches"
      loading={loading}
      value={current}
      onValueChange={(name) => {
        if (busy || name === current) return;
        onSwitch(name, false);
      }}
      onCreate={busy ? undefined : (name) => onSwitch(name, true)}
      createLabel={(name) => (
        <>
          Create branch <span className="font-mono">{name}</span>
        </>
      )}
      options={branches.map((b) => ({
        value: b.name,
        label: b.name,
        icon: <Icon name="branch" size="md" className="text-hue-violet" />,
        meta: b.upstream ?? undefined,
        disabled: busy,
        testId: "scm-branch-item",
        data: { "data-branch": b.name, "data-current": b.current ? "true" : undefined },
      }))}
    />
  );
}
