import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { SectionGroup } from "@/components/ui/section";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { addProject, useWorkspace } from "@/data/store";
import { cn } from "@/lib/utils";
import { remoteHost } from "@/remote/remote-config";
import { BOARD_TEMPLATES, type BoardTemplateId, columnChain } from "./board-setup-view";
import { closeBoardSheet, openBoardSetupSheet } from "./board-sheets";

const COPY = {
  title: "New board",
  sub: "A board runs one project's cards",
  startFrom: "Start from",
  project: "Project",
  pickProject: "Pick a project",
  addProject: "Add a project…",
  machine: "Machine",
  cancel: "Cancel",
  next: "Continue",
} as const;

const ADD_PROJECT = "__add-project";

/**
 * New board (UI v3 NewBoardSheetSlack): a board is a project's. Pick how it starts (a workflow
 * template: real column sets, written by Board setup) and its project (one in the list, or a folder
 * added here), then Continue opens Board setup for that project with the template picked.
 */
export function NewBoardSheet() {
  const workspace = useWorkspace();
  const projects = (workspace?.projects.map((e) => e.project) ?? []).filter((p) => p.archivedAt === undefined);
  const [template, setTemplate] = useState<BoardTemplateId>("ship");
  const [projectId, setProjectId] = useState<string | null>(null);
  const machine = remoteHost()?.hostName ?? "This Mac";

  const pickProject = async (value: string): Promise<void> => {
    if (value !== ADD_PROJECT) {
      setProjectId(value);
      return;
    }
    const id = await addProject();
    if (id !== null) setProjectId(id);
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeBoardSheet())}>
      <DialogContent
        data-testid="new-board-sheet"
        className="flex max-h-5/6 flex-col gap-0 overflow-hidden rounded-dialog border-0 bg-bg p-0 shadow-sheet ring-1 ring-sidebar-line sm:max-w-160"
      >
        <header className="flex shrink-0 flex-col gap-0.5 pt-4.5 pr-12 pb-3 pl-6">
          <DialogTitle className="text-ui-headline font-semibold">{COPY.title}</DialogTitle>
          <DialogDescription className="sr-only">{COPY.sub}</DialogDescription>
        </header>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-6 pt-1.5 pb-5">
          <h3 className="text-ui-base font-semibold">{COPY.startFrom}</h3>
          <div role="radiogroup" aria-label={COPY.startFrom} className="grid grid-cols-2 gap-2.5">
            {BOARD_TEMPLATES.map((t) => {
              const on = t.id === template;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  data-testid="new-board-template"
                  data-template={t.id}
                  onClick={() => setTemplate(t.id)}
                  className={cn(
                    "flex min-w-0 flex-col gap-3 rounded-card bg-surface p-3.5 text-left ring-1 ring-sidebar-line outline-none transition-colors ring-inset hover:bg-s3-fill focus-visible:ring-2 focus-visible:ring-ring",
                    on && "ring-text",
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <span className="inline-flex size-7 items-center justify-center rounded-lg bg-s3-fill">
                      <Icon name={t.icon} size="sm" />
                    </span>
                    <span className="flex-1 text-ui-md font-medium">{t.name}</span>
                    <span
                      aria-hidden
                      className={cn(
                        "inline-flex size-4 items-center justify-center rounded-full ring-1 ring-s3-muted ring-inset",
                        on && "bg-text ring-text",
                      )}
                    >
                      {on ? <span className="size-1.5 rounded-full bg-bg" /> : null}
                    </span>
                  </span>
                  <span aria-hidden className="flex gap-1">
                    {t.columns.map((c) => (
                      <span key={c.id} className={cn("h-1 flex-1 rounded-full", on ? "bg-text" : "bg-s3-fill-2")} />
                    ))}
                  </span>
                  <span className="flex min-w-0 flex-col gap-1.5">
                    <span className="truncate text-ui-sm text-s3-muted">{columnChain(t.columns)}</span>
                    <span className="truncate text-ui-base">{t.blurb}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <SectionGroup className="mt-2">
            <div className="flex min-h-11 items-center gap-3 py-1.5 pr-2 pl-3.5 text-ui-base">
              <span className="flex-1">{COPY.project}</span>
              <Select value={projectId ?? undefined} onValueChange={(v) => void pickProject(v)}>
                <SelectTrigger data-testid="new-board-project" size="sm" className="max-w-60 rounded-lg">
                  <Icon name="folder" size="sm" />
                  <SelectValue placeholder={COPY.pickProject} />
                </SelectTrigger>
                <SelectContent>
                  {projects.map((p) => (
                    <SelectItem key={p.id} value={p.id} data-testid="new-board-project-option">
                      {p.name}
                    </SelectItem>
                  ))}
                  {projects.length === 0 ? null : <SelectSeparator />}
                  <SelectItem value={ADD_PROJECT} data-testid="new-board-add-project">
                    {COPY.addProject}
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex min-h-11 items-center gap-3 py-1.5 pr-3.5 pl-3.5 text-ui-base">
              <span className="flex-1">{COPY.machine}</span>
              <span data-testid="new-board-machine" className="flex items-center gap-2 text-s3-muted">
                <Icon name="computer" size="sm" />
                {machine}
              </span>
            </div>
          </SectionGroup>
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-sidebar-line px-6 py-3.5">
          <Button type="button" variant="outline" size="sm" className="rounded-md px-3.5" onClick={closeBoardSheet}>
            {COPY.cancel}
          </Button>
          <Button
            type="button"
            size="sm"
            data-testid="new-board-continue"
            className="rounded-md px-4"
            disabled={projectId === null}
            onClick={() => projectId !== null && openBoardSetupSheet(projectId, template)}
          >
            {COPY.next}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  );
}
