import type { IDockviewHeaderActionsProps } from "dockview-react";

/** No controls: a marker per group, so the owner and the tests can count groups. */
export function GroupActions({ group, isGroupActive }: IDockviewHeaderActionsProps) {
  return (
    <div
      data-testid="dock-group"
      data-group-id={group.id}
      data-active={isGroupActive ? "true" : "false"}
      className="h-full"
    />
  );
}
