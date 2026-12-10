import { lazy, Suspense, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { diskText, type EditorDoc, keepMine, reloadFile } from "./editor-store";

/*
 * The conflict bar's Compare: the file as it is on disk now against the unsaved buffer, as a diff
 * (the review pane's renderer, loaded on first use), with the same two ways out.
 */

const TextsDiff = lazy(() => import("@/review/file-diff").then((m) => ({ default: m.TextsDiff })));

export function CompareDialog({ tabId, doc, open, onOpenChange }: { tabId: string; doc: EditorDoc; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [disk, setDisk] = useState<{ ok: true; text: string } | { ok: false; why: string } | null>(null);
  useEffect(() => {
    if (!open) return;
    setDisk(null);
    let live = true;
    void diskText(tabId, doc.path).then((r) => {
      if (live) setDisk(r);
    });
    return () => {
      live = false;
    };
  }, [open, tabId, doc.path]);
  const mine = doc.state?.doc.toString() ?? "";
  const name = doc.path.split("/").at(-1) ?? doc.path;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex flex-col gap-4 sm:max-w-4xl" data-testid="editor-compare">
        <DialogHeader>
          <DialogTitle>{`Compare ${name}`}</DialogTitle>
          <DialogDescription>Red is on disk now, green is your unsaved version.</DialogDescription>
        </DialogHeader>
        <div className="h-96 min-h-0 overflow-auto rounded-md border border-border">
          {disk === null ? (
            <div className="flex items-center gap-2 p-4 text-ui-sm text-text-muted">
              <Spinner className="size-icon-sm" />
              Reading the file…
            </div>
          ) : !disk.ok ? (
            <div className="p-4 text-ui-sm text-status-danger">{disk.why}</div>
          ) : (
            <Suspense fallback={<Spinner className="m-4 size-icon-sm" />}>
              <TextsDiff name={name} before={disk.text} after={mine} />
            </Suspense>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="secondary"
            onClick={() => {
              onOpenChange(false);
              void reloadFile(tabId, doc.path, "Reloaded from disk");
            }}
          >
            Reload (discard mine)
          </Button>
          <Button
            onClick={() => {
              onOpenChange(false);
              keepMine(tabId, doc.path);
            }}
          >
            Keep mine
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
