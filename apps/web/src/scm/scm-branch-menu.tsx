import type { ScmBranch } from "@aftermath/contracts";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { ListItem } from "@/components/ui/list-item";
import { cn } from "@/lib/utils";

/*
 * UI 2: the branch picker's list, opened from the toolbar's branch button (UI v3: the Git page header's branch chip): a new branch's name
 * (Enter or Create), then the local branches, the current one checked. UI 11: branches in violet
 * (the toolbar's and the history's branch colour), the current one's check in green.
 */
export function ScmBranchMenu({
  branches,
  busy,
  onSwitch,
  className,
}: {
  readonly className?: string;
  readonly branches: ReadonlyArray<ScmBranch>;
  readonly busy: boolean;
  readonly onSwitch: (branch: string, create: boolean) => void;
}) {
  const [name, setName] = useState("");
  const trimmed = name.trim();
  return (
    <Card data-testid="scm-branch-menu" className={cn("flex max-h-72 flex-col overflow-hidden", className)}>
      <div className="flex items-center gap-2 border-b border-border p-2">
        <Input
          data-testid="scm-branch-new"
          aria-label="New branch name"
          placeholder="New branch name"
          value={name}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy && trimmed !== "") onSwitch(trimmed, true);
          }}
          className="h-8 font-mono text-ui-base"
        />
        <Button type="button" size="sm" variant="secondary" data-testid="scm-branch-create" disabled={busy || trimmed === ""} onClick={() => onSwitch(trimmed, true)}>
          <Icon name="newBranch" size="sm" className="text-hue-violet" />
          Create
        </Button>
      </div>
      <ul className="flex min-h-0 flex-col overflow-auto p-1">
        {branches.map((b) => (
          <li key={b.name}>
            <ListItem
              asChild
              selected={b.current}
              icon={<Icon name={b.current ? "check" : "branch"} className={b.current ? "text-hue-green" : "text-hue-violet"} />}
              title={<span className="font-mono">{b.name}</span>}
              trailing={b.upstream ?? undefined}
              className="py-1.5"
            >
              <button
                type="button"
                data-testid="scm-branch-item"
                data-branch={b.name}
                data-current={b.current || undefined}
                disabled={b.current || busy}
                onClick={() => onSwitch(b.name, false)}
              />
            </ListItem>
          </li>
        ))}
      </ul>
    </Card>
  );
}
