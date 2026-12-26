import type { Artifact, GrantedDesign } from "@aftermath/contracts";
import { pushNoticeToast } from "@/board/toast-store";
import { DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { useArtifacts } from "@/data/artifacts";
import { call } from "@/data/connection";
import type { DesignEdits } from "./design-edits";

/* The design system a design uses: one of the project's, or one its agent makes of this design. */

const NONE = "";
const ASK = "Make a design system from this design: its colours, type, spacing, corners and shadows as named values, its repeated components, and the rules it follows. Then put it on this design with design_use_system and use its values in the screens where they stand for the same thing.";

export function DesignSystemItems({ artifact, design, old, edits, onOpen }: { artifact: Artifact; design: GrantedDesign; old: boolean; edits: DesignEdits; onOpen: (id: string) => void }) {
  const { list } = useArtifacts(artifact.projectId);
  const systems = list.filter((a) => a.kind === "system");
  const used = design.system;
  const now = systems.find((s) => s.id === used?.id);
  const make = async (): Promise<void> => {
    const screen = design.screens.find((s) => s.rev !== null);
    if (screen === undefined) return;
    const r = await call((c) => c.SendDesignRequest({ id: artifact.id, screenId: screen.id, target: null, text: ASK }));
    pushNoticeToast(r.ok ? "Asked the agent for a design system." : "Couldn't ask the agent. Try again.");
  };
  return (
    <>
      <DropdownMenuRadioGroup value={used?.id ?? NONE} onValueChange={(id) => id !== (used?.id ?? NONE) && void edits.edit([{ do: "system", system: id === NONE ? null : id }])}>
        <DropdownMenuRadioItem value={NONE} disabled={old}>
          None
        </DropdownMenuRadioItem>
        {systems.map((s) => (
          <DropdownMenuRadioItem key={s.id} value={s.id} disabled={old} data-testid="design-system-item">
            {s.title}
          </DropdownMenuRadioItem>
        ))}
        {used !== undefined && now === undefined ? (
          <DropdownMenuRadioItem value={used.id} disabled>
            {used.title}
          </DropdownMenuRadioItem>
        ) : null}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      {now === undefined || used === undefined ? null : (
        <>
          {now.version === used.version || old ? null : (
            <DropdownMenuItem data-testid="design-system-update" onSelect={() => void edits.edit([{ do: "system", system: now.id }])}>
              Update to version {now.version}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => onOpen(now.id)}>Open {now.title}</DropdownMenuItem>
        </>
      )}
      <DropdownMenuItem data-testid="design-system-make" disabled={old || artifact.threadId === null || !design.screens.some((s) => s.rev !== null)} onSelect={() => void make()}>
        Make one from this design
      </DropdownMenuItem>
    </>
  );
}
