import { type NewChatMode, newChatMode, type SandboxPrefs } from "@aftermath/contracts";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { call } from "@/data/connection";
import { ManagedLabel, useLocked } from "./managed";

/*
 * Approvals: the mode a chat the owner opens starts in (`sandbox.newChatMode`). One control for
 * Settings › Sandbox and onboarding's Preferences. Each chat's composer still switches its own.
 */

export const APPROVALS_LABEL = "Approvals";
export const APPROVALS_HINT = "When agents edit files or run commands in a new thread. Each thread can switch.";

const MODE_LABEL: Readonly<Record<NewChatMode, string>> = { ask: "Ask every time", auto: "Auto" };
/** Ask first: the cautious choice reads first, as the design draws it. */
const ORDER: ReadonlyArray<NewChatMode> = ["ask", "auto"];

/** Stores the choice; the section is replaced whole, so the rest is sent as it stands. Resolves to whether it was saved. */
export const saveNewChatMode = async (sandbox: SandboxPrefs, mode: NewChatMode): Promise<boolean> =>
  (await call((c) => c.UpdateSettings({ sandbox: { ...sandbox, newChatMode: mode } }))).ok;

export function ApprovalsControl({
  sandbox,
  onSaved,
}: {
  readonly sandbox: SandboxPrefs;
  /** Called with whether the save went through. */
  readonly onSaved?: (ok: boolean) => void;
}) {
  const mode = newChatMode(sandbox);
  const locked = useLocked("sandbox.newChatMode");
  return (
    <SegmentedControl
      data-testid="approvals-mode"
      data-value={mode}
      aria-label={APPROVALS_LABEL}
      value={mode}
      onValueChange={(v) => {
        if (v !== mode) void saveNewChatMode(sandbox, v as NewChatMode).then((ok) => onSaved?.(ok));
      }}
    >
      {ORDER.map((m) => (
        <SegmentedControlItem key={m} value={m} disabled={locked} data-testid={`approvals-mode-${m}`}>
          {MODE_LABEL[m]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}
