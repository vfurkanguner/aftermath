import { type Artifact, type DesignTweak, EXPORT_SCALES, type ExportScale, type GrantedScreen } from "@aftermath/contracts";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Switch } from "@/components/ui/switch";
import { exportSummary, FILE_KINDS, FILE_NAMES, type FileKind, type SaveOptions } from "./design-export";
import { ScreenPicker, usePickedScreens } from "./screen-picker";

/* Some of a design's screens as files: which, in what form, and how large the pictures are. */

function Line({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-h-8 shrink-0 items-center justify-between gap-4 text-ui-base text-text">
      <span aria-hidden>{label}</span>
      {children}
    </div>
  );
}

export function ExportDialog({ artifact, screens, tweaks, busy, onSave, onClose }: { artifact: Artifact; screens: readonly GrantedScreen[]; tweaks: readonly DesignTweak[]; busy: boolean; onSave: (as: FileKind, options: SaveOptions) => Promise<boolean>; onClose: () => void }) {
  const picked = usePickedScreens(screens);
  const [as, setAs] = useState<FileKind>("png");
  const [scale, setScale] = useState<ExportScale>(2);
  const [clear, setClear] = useState(false);
  const picture = as === "png" || as === "svg";
  const save = async (): Promise<void> => {
    const options: SaveOptions = { screens: picked.chosen.map((s) => s.id), ...(as === "png" ? { scale } : {}), ...(picture && clear ? { clear } : {}) };
    if (await onSave(as, options)) onClose();
  };
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent data-testid="export-dialog" className="flex max-h-9/10 flex-col gap-4 overflow-y-auto sm:max-w-120">
        <DialogHeader>
          <DialogTitle className="truncate pr-8 leading-normal">Export {artifact.title}</DialogTitle>
          <DialogDescription className="sr-only">Pick the screens, the format and the size.</DialogDescription>
        </DialogHeader>
        <ScreenPicker screens={screens} tweaks={tweaks} picked={picked} />
        <Line label="Format">
          <SegmentedControl aria-label="Format" value={as} onValueChange={(next) => setAs(next as FileKind)}>
            {FILE_KINDS.map((kind) => (
              <SegmentedControlItem key={kind} value={kind} data-testid={`export-as-${kind}`}>
                {FILE_NAMES[kind]}
              </SegmentedControlItem>
            ))}
          </SegmentedControl>
        </Line>
        {as === "png" ? (
          <Line label="Size">
            <SegmentedControl aria-label="Size" value={String(scale)} onValueChange={(next) => setScale(Number(next) as ExportScale)}>
              {EXPORT_SCALES.map((n) => (
                <SegmentedControlItem key={n} value={String(n)} data-testid={`export-scale-${n}`}>
                  {n}×
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </Line>
        ) : null}
        {picture ? (
          <Line label="Clear background">
            <Switch aria-label="Clear background" data-testid="export-clear" checked={clear} onCheckedChange={setClear} />
          </Line>
        ) : null}
        <div className="flex items-center gap-2">
          <span data-testid="export-summary" className="mr-auto min-w-0 truncate text-ui-sm text-text-muted">
            {exportSummary(picked.chosen, as, scale)}
          </span>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" size="sm" data-testid="export-save" disabled={busy || picked.chosen.length === 0} onClick={() => void save()}>
            {busy ? "Saving…" : "Save"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
