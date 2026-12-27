import { type Artifact, type ArtifactVersion, designValues, type ExportKind } from "@aftermath/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { kindIcon } from "@/artifacts/gallery-view";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState } from "@/components/ui/empty-state";
import { Icon, type IconName } from "@/components/ui/icon";
import { ListItem } from "@/components/ui/list-item";
import { Spinner } from "@/components/ui/spinner";
import { Toolbar, ToolbarButton, ToolbarGroup } from "@/components/ui/toolbar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { pushNoticeToast } from "@/board/toast-store";
import { artifactPublished, loadArtifact, loadArtifacts, useArtifact, useArtifacts } from "@/data/artifacts";
import { call } from "@/data/connection";
import { useDesignComments } from "@/data/design-comments";
import type { ActiveChat } from "@/dock/dock-store";
import { canRender, frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { cn } from "@/lib/utils";
import { isRemoteWindow } from "@/remote/remote-config";
import { agoText } from "@/scm/scm-view";
import { bridge, openInBrowser } from "../browser/browser-store";
import { setTabArtifact, type SideTab } from "../side-tabs-store";
import { ShareButton } from "./share-button";
import { useDesign } from "./design-edits";
import { useDesignLive } from "./design-live";
import { copyForAgent, EXPORT_NAMES, type FileKind, saveExport, type SaveOptions, savePdf } from "./design-export";
import { DesignView } from "./design-view";
import { ExportDialog } from "./export-dialog";
import { ExportMenu } from "./export-menu";
import { HandOffDialog, useHandOff } from "./hand-off-dialog";
import { PdfView } from "./pdf-view";
import { SheetView } from "./sheet-view";
import { SystemView } from "./system-view";
import { WhiteboardView } from "./whiteboard-view";

/*
 * The side panel's Artifacts tab: what the project's agents made to look at. A list, or one
 * artifact: its page in a sandboxed frame that reaches no network, any version of it, Reload and
 * Open in browser; a design is its canvas instead (`design-canvas.tsx`). The newest version follows each publish; a version picked by hand stays.
 */

const GONE = "This artifact is no longer available.";
const FAILED = "Couldn't load this artifact.";

export function ArtifactsTab({ chat, tab }: { chat: ActiveChat; tab: SideTab }) {
  const show = (id: string | null, version?: number): void => setTabArtifact(chat.key, tab.id, id, version);
  return tab.artifactId === undefined ? (
    <ArtifactsList projectId={chat.projectId} onOpen={(id) => show(id)} />
  ) : (
    <ArtifactView
      key={tab.artifactId}
      chat={chat}
      tabId={tab.id}
      id={tab.artifactId}
      picked={tab.artifactVersion}
      onBack={() => show(null)}
      onPick={(version) => show(tab.artifactId ?? null, version)}
    />
  );
}

function Retry({ text, onRetry }: { text: string; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 p-8 text-center text-ui-sm text-text-muted">
      {text}
      <Button type="button" variant="outline" size="xs" onClick={onRetry}>
        Try again
      </Button>
    </div>
  );
}

function ArtifactsList({ projectId, onOpen }: { projectId: string; onOpen: (id: string) => void }) {
  const { list, load } = useArtifacts(projectId);
  const now = Date.now();
  if (list.length === 0) {
    if (load === "failed") return <Retry text="Couldn't load the artifacts." onRetry={() => void loadArtifacts(projectId)} />;
    if (load !== "done") return <Loading />;
    return (
      <EmptyState
        data-testid="artifacts-empty"
        className="h-full"
        icon="artifact"
        title="No artifacts yet"
        description="Ask any agent for a page or a report, type /design for screens on a canvas, /whiteboard for a board to draw on together, /sheet for a spreadsheet, or /pdf for a document. Ask for a design system too, and every design can share its colours and type. It opens here."
      />
    );
  }
  return (
    <ul data-testid="artifacts-list" aria-label="Artifacts" className="flex h-full flex-col gap-0.5 overflow-y-auto p-2">
      {list.map((a: Artifact) => (
        <li key={a.id} data-testid="artifact-row" data-artifact-id={a.id} className="flex">
          <ListItem asChild icon={<Icon name={kindIcon(a.kind)} />} title={a.title} meta={`Version ${a.version} · ${agoText(a.updatedMs, now)}`}>
            <button type="button" onClick={() => onOpen(a.id)} />
          </ListItem>
        </li>
      ))}
    </ul>
  );
}

function Loading() {
  return (
    <div role="status" aria-label="Loading" className="flex justify-center p-8 text-text-muted">
      <Spinner />
    </div>
  );
}

function Action({ label, icon, testId, onClick }: { label: string; icon: IconName; testId: string; onClick: () => void }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <ToolbarButton aria-label={label} data-testid={testId} onClick={onClick}>
          <Icon name={icon} />
        </ToolbarButton>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

type Frame = { readonly key: string; readonly src: string | null };

function ArtifactView({
  chat,
  tabId,
  id,
  picked,
  onBack,
  onPick,
}: {
  chat: ActiveChat;
  tabId: string;
  id: string;
  picked: number | undefined;
  onBack: () => void;
  onPick: (version: number | undefined) => void;
}) {
  const { detail, load, gone } = useArtifact(id);
  const newest = detail?.artifact.version;
  const version = picked ?? newest;
  const [attempt, setAttempt] = useState(0);
  const [frame, setFrame] = useState<Frame | null>(null);
  const isDesign = detail?.artifact.kind === "design";
  const remote = isRemoteWindow();
  /** This Mac's own window; a host's shows its designs too. */
  const own = canRender();
  const renders = own || (isDesign && remote);
  const live = useDesignLive(isDesign && renders ? id : undefined);
  const design = useDesign(renders ? detail?.artifact : undefined, version, attempt, live.others);
  /** Shown as what it is, not as the page a link shows. */
  const isDoc = detail?.artifact.kind === "whiteboard" || detail?.artifact.kind === "sheet" || detail?.artifact.kind === "pdf" || detail?.artifact.kind === "system";
  const old = newest !== undefined && version !== newest;
  const notes = useDesignComments(isDesign && own ? id : undefined);
  const drawn = design.design?.screens.filter((s) => s.rev !== null && s.hidden !== true) ?? [];
  const tweaks = design.design === null ? [] : designValues(design.design);
  const handOff = useHandOff(chat, detail?.artifact.projectId);
  /** The dialog that is open: the hand-off to this agent, or the choice of what to save. */
  const [open, setOpen] = useState<{ readonly handOff: string } | "export" | null>(null);
  const [restoring, setRestoring] = useState(false);
  const restore = async (): Promise<void> => {
    if (version === undefined) return;
    setRestoring(true);
    const r = await call((c) => c.RestoreArtifact({ id, version }));
    if (r.ok) {
      await artifactPublished(id);
      onPick(undefined);
    } else pushNoticeToast("Couldn't restore this version.");
    setRestoring(false);
  };
  const [saving, setSaving] = useState(false);
  /** The version that shows, as a file. */
  const save = async (as: FileKind, options: SaveOptions = {}): Promise<boolean> => {
    if (version === undefined || detail === null || saving) return false;
    setSaving(true);
    const of = { id, version, ...options };
    const saved = as === "pdf" ? await savePdf(of, detail.artifact.title) : await saveExport(of, as);
    setSaving(false);
    return saved;
  };
  // A frame is shown only for the version and attempt it was granted for.
  const wanted = version === undefined ? null : `${version}#${attempt}`;
  useEffect(() => {
    if (!renders || detail === null || isDesign || isDoc || version === undefined || wanted === null) return;
    let stale = false;
    void call((c) => c.GrantArtifact({ id, version })).then((r) => {
      if (!stale) setFrame({ key: wanted, src: r.ok ? frameSrc(r.value.url) : null });
    });
    return () => {
      stale = true;
    };
  }, [renders, detail === null, isDesign, isDoc, id, version, wanted]);

  const src = frame !== null && frame.key === wanted ? frame.src : undefined;
  let body: ReactNode;
  if (gone) body = <EmptyState className="flex-1" icon="artifact" title={GONE} />;
  else if (detail === null) body = load === "failed" ? <Retry text={FAILED} onRetry={() => void loadArtifact(id)} /> : <Loading />;
  else if (!renders) body = <EmptyState className="flex-1" icon="artifact" title="Open this on the Mac that runs Aftermath" description="Only designs show in another Mac's window for now." />;
  else if (isDesign) {
    if (design.failed) body = <Retry text={FAILED} onRetry={() => setAttempt((n) => n + 1)} />;
    else if (design.design === null) body = <Loading />;
    else body = <DesignView artifact={detail.artifact} design={design.design} edits={design} live={live} old={old} notes={notes} onVersion={(v) => onPick(v === newest ? undefined : v)} version={version!} onOpen={(other) => setTabArtifact(chat.key, tabId, other)} />;
  } else if (isDoc && version !== undefined) {
    const View = detail.artifact.kind === "sheet" ? SheetView : detail.artifact.kind === "pdf" ? PdfView : detail.artifact.kind === "system" ? SystemView : WhiteboardView;
    body = <View key={version === newest ? "newest" : version} artifact={detail.artifact} version={version} old={old} attempt={attempt} />;
  }
  else if (src === undefined) body = <Loading />;
  else if (src === null) body = <Retry text={FAILED} onRetry={() => setAttempt((n) => n + 1)} />;
  else {
    body = (
      <div className="min-h-0 flex-1">
        <SandboxedFrame key={`${frame?.key}`} testId="artifact-frame" src={src} title={detail.artifact.title} height="100%" eager />
      </div>
    );
  }
  return (
    <div data-testid="artifact-view" data-artifact-id={id} data-version={version} className="@container/design flex h-full min-h-0 flex-col">
      <Toolbar aria-label="Artifact" className="border-b border-border">
        <ToolbarGroup>
          <Action label="All artifacts" icon="arrowLeft" testId="artifact-back" onClick={onBack} />
        </ToolbarGroup>
        {detail === null || version === undefined ? null : (
          <>
            <span className={cn("min-w-0 truncate text-ui-base text-text", isDesign && "hidden @sm/design:inline")} title={detail.artifact.title}>
              {detail.artifact.title}
            </span>
            <ToolbarGroup align="end">
              <VersionMenu versions={detail.versions} version={version} newest={detail.artifact.version} onPick={onPick} />
              {renders ? (
                <Action label="Reload" icon="reload" testId="artifact-reload" onClick={() => setAttempt((n) => n + 1)} />
              ) : null}
              {typeof src === "string" && bridge() !== undefined ? (
                <Action label="Open in browser" icon="external" testId="artifact-open-browser" onClick={() => openInBrowser(chat.key, chat.projectId, src)} />
              ) : null}
              {own && !isDesign && detail.artifact.kind !== "pdf" ? <DownloadMenu busy={saving} onSave={(as) => void save(as)} /> : null}
              {detail.artifact.kind === "pdf" || remote ? null : <ShareButton detail={detail} />}
              {isDesign && own ? (
                <ExportMenu
                  busy={saving}
                  screens={drawn.length}
                  agents={old ? null : handOff.agents}
                  onHandOff={(agent) => setOpen({ handOff: agent })}
                  onCopy={() => void copyForAgent({ id, version, title: detail.artifact.title, screens: drawn, tweaks })}
                  onSave={(as) => void save(as)}
                  onChoose={() => setOpen("export")}
                />
              ) : null}
              {old ? (
                <ToolbarButton data-testid="artifact-restore" disabled={restoring} title="Make this the newest version" onClick={() => void restore()}>
                  Restore
                </ToolbarButton>
              ) : null}
            </ToolbarGroup>
          </>
        )}
      </Toolbar>
      {body}
      {open === null || detail === null ? null : open === "export" ? (
        <ExportDialog artifact={detail.artifact} screens={drawn} tweaks={tweaks} busy={saving} onSave={save} onClose={() => setOpen(null)} />
      ) : (
        <HandOffDialog to={handOff} agentId={open.handOff} artifact={detail.artifact} screens={drawn} tweaks={tweaks} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}

const ABOUT: Readonly<Record<ExportKind, string>> = { png: "A picture of the page", svg: "Shapes and words a drawing tool can edit", html: "The page as one file", zip: "The page with its files" };
/** What an artifact can be taken out as; a design has its own way (`export-menu.tsx`). */
function DownloadMenu({ busy, onSave }: { busy: boolean; onSave: (as: FileKind) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolbarButton aria-label={busy ? "Making the file…" : "Download"} title={busy ? "Making the file…" : "Download"} disabled={busy} data-testid="artifact-download">
          <Icon name="download" />
        </ToolbarButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-72">
        {(["png", "svg", "html", "zip"] as const).map((as) => (
          <DropdownMenuItem key={as} data-testid={`artifact-export-${as}`} description={ABOUT[as]} onSelect={() => onSave(as)}>
            {EXPORT_NAMES[as]}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem data-testid="artifact-print" description="The page, on paper" onSelect={() => onSave("pdf")}>
          PDF
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function VersionMenu({
  versions,
  version,
  newest,
  onPick,
}: {
  versions: readonly ArtifactVersion[];
  version: number;
  newest: number;
  onPick: (version: number | undefined) => void;
}) {
  const now = Date.now();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <ToolbarButton data-testid="artifact-version">
          Version {version}
          <Icon name="chevronDown" size="sm" aria-hidden />
        </ToolbarButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="max-h-80 w-64">
        {/* The newest is followed, not pinned: the next publish shows by itself. */}
        <DropdownMenuRadioGroup value={String(version)} onValueChange={(v) => onPick(Number(v) === newest ? undefined : Number(v))}>
          {versions.map((v) => (
            <DropdownMenuRadioItem key={v.version} value={String(v.version)} data-testid="artifact-version-item" description={v.note === "" ? undefined : v.note} meta={agoText(v.createdMs, now)}>
              Version {v.version}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
