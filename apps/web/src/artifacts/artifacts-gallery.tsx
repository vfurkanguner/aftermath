import { type Artifact, isGeneralProject } from "@aftermath/contracts";
import { useMemo, useState } from "react";
import { insertIntoComposer } from "@/chat/composer";
import { AgentLogoMark } from "@/components/agent-logo";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Icon } from "@/components/ui/icon";
import { PageBody, PageEmpty, PageHeader } from "@/components/ui/page";
import { SegmentedControl, SegmentedControlItem } from "@/components/ui/segmented-control";
import { Spinner } from "@/components/ui/spinner";
import { ALL_PROJECTS, loadArtifacts, useArtifacts } from "@/data/artifacts";
import { getThreadMeta, useWorkspace } from "@/data/store";
import { draftKey, openDraft, openThread } from "@/dock/dock-store";
import { agoText } from "@/scm/scm-view";
import { openArtifact } from "@/side/artifacts/artifact-reveal";
import { ArtifactPreview } from "@/side/artifacts/preview";
import { SearchBox } from "@/skills/shared";
import { filterArtifacts, GALLERY_KINDS, type GalleryKind, kindLabel } from "./gallery-view";

/*
 * The Artifacts gallery (the sidebar's Artifacts): every project's pages and designs as live
 * pictures, newest first. One opens in the side panel of the chat that made it, or of a new thread
 * when that chat is gone. New page and New design start a thread with the words already in it.
 */

const EVERY = "all";

const open = (a: Artifact): void => {
  const threadId = a.threadId !== null && getThreadMeta(a.threadId) !== undefined ? a.threadId : null;
  if (threadId !== null) {
    openThread(threadId, a.projectId);
    openArtifact(threadId, a.id);
    return;
  }
  const panelId = openDraft(a.projectId);
  if (panelId !== null) openArtifact(draftKey(panelId), a.id);
};

export function ArtifactsGallery() {
  const { list, load } = useArtifacts(ALL_PROJECTS);
  const workspace = useWorkspace();
  const projects = useMemo(() => (workspace?.projects ?? []).map((e) => e.project), [workspace]);
  const [kind, setKind] = useState<GalleryKind>("all");
  const [projectId, setProjectId] = useState<string>(EVERY);
  const [query, setQuery] = useState("");
  const nameOf = (id: string): string => {
    const project = projects.find((p) => p.id === id);
    return project === undefined ? "" : isGeneralProject(project) ? "Daily thread" : project.name;
  };
  const shown = filterArtifacts(list, { kind, projectId: projectId === EVERY ? null : projectId, query });
  const now = Date.now();
  const make = (text: string): void => {
    const first = projects.find((p) => !isGeneralProject(p));
    const panelId = openDraft(projectId === EVERY ? (first?.id ?? null) : projectId, { focusComposer: true });
    if (panelId !== null) insertIntoComposer(panelId, text);
  };
  const buttons = (
    <>
      <Button type="button" variant="outline" size="row" className="px-3 font-semibold" data-testid="artifacts-new-page" onClick={() => make("Make a page that shows ")}>
        New page
      </Button>
      <Button type="button" variant="primary" size="row" className="px-3 font-semibold" data-testid="artifacts-new-design" onClick={() => make("/design ")}>
        <Icon name="add" size="auto" className="size-3" />
        New design
      </Button>
    </>
  );
  return (
    <div data-testid="artifacts-gallery" className="flex h-full min-h-0 flex-col bg-bg">
      <PageHeader icon="artifact" title="Artifacts">
        {buttons}
      </PageHeader>
      {load === "done" && list.length === 0 ? (
        <PageEmpty data-testid="artifacts-gallery-empty" icon="artifact" title="No artifacts yet" action={<div className="flex gap-2">{buttons}</div>} />
      ) : (
        <PageBody className="@container max-w-250">
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl size="sm" className="h-7.5" aria-label="Which artifacts" value={kind} onValueChange={(v) => setKind(GALLERY_KINDS.find((k) => k.value === v)?.value ?? "all")}>
              {GALLERY_KINDS.map((k) => (
                <SegmentedControlItem key={k.value} value={k.value} data-testid={`artifacts-kind-${k.value}`} className="h-6.5 flex-none px-2.5">
                  {k.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="sm" data-testid="artifacts-project" className="text-text-muted">
                  {projectId === EVERY ? "All projects" : nameOf(projectId)}
                  <Icon name="chevronDown" size="sm" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-80 w-56">
                <DropdownMenuRadioGroup value={projectId} onValueChange={setProjectId}>
                  <DropdownMenuRadioItem value={EVERY}>All projects</DropdownMenuRadioItem>
                  {projects
                    .filter((p) => list.some((a) => a.projectId === p.id))
                    .map((p) => (
                      <DropdownMenuRadioItem key={p.id} value={p.id}>
                        {nameOf(p.id)}
                      </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <div className="ml-auto w-56">
              <SearchBox testId="artifacts-search" label="Search artifacts" value={query} onChange={setQuery} />
            </div>
          </div>
          {load === "failed" && list.length === 0 ? (
            <div role="alert" className="flex flex-col items-center gap-3 py-12 text-ui-sm text-text-muted">
              Couldn't load the artifacts.
              <Button type="button" variant="outline" size="xs" onClick={() => void loadArtifacts(ALL_PROJECTS)}>
                Try again
              </Button>
            </div>
          ) : list.length === 0 ? (
            <div role="status" aria-label="Loading" className="flex justify-center py-12">
              <Spinner />
            </div>
          ) : shown.length === 0 ? (
            <p className="py-6 text-center text-ui-sm text-text-muted">No artifacts match.</p>
          ) : (
            <ul aria-label="Artifacts" className="grid gap-4 @md:grid-cols-2 @3xl:grid-cols-3">
              {shown.map((a) => (
                <li key={a.id}>
                  <button
                    type="button"
                    data-testid="gallery-artifact"
                    data-artifact-id={a.id}
                    onClick={() => open(a)}
                    className="group flex w-full flex-col overflow-hidden rounded-panel border border-sidebar-line bg-surface text-left outline-none hover:border-text-muted focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="block h-43 w-full border-b border-sidebar-line">
                      <ArtifactPreview artifact={a} />
                    </span>
                    <span className="flex w-full flex-col gap-1 px-3.5 py-3">
                      <span className="flex items-baseline gap-2">
                        <span className="min-w-0 flex-1 truncate text-ui-base font-medium text-text">{a.title}</span>
                        <span className="shrink-0 text-ui-sm text-text-muted">{agoText(a.updatedMs, now)}</span>
                      </span>
                      <span className="flex items-center gap-2 text-ui-sm text-text-muted">
                        <span className="min-w-0 flex-1 truncate">{[kindLabel(a.kind), nameOf(a.projectId)].filter((t) => t !== "").join(" · ")}</span>
                        <AgentLogoMark agent={a.agent} size="sm" />
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </PageBody>
      )}
    </div>
  );
}
