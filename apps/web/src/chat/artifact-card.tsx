import { artifactOfToolCall } from "@aftermath/contracts";
import { kindIcon, kindLabel } from "@/artifacts/gallery-view";
import { Icon } from "@/components/ui/icon";
import { useArtifact } from "@/data/artifacts";
import { openArtifact } from "@/side/artifacts/artifact-reveal";
import type { ToolPart } from "./tool-row";

/** Under the tool call that published an artifact: what it made, and the way to it. Nothing for any other call. */
export function ArtifactCard({ threadId, part }: { threadId: string; part: ToolPart }) {
  const ref = artifactOfToolCall(part.name, part.output, part.isError);
  return ref === null ? null : <Card threadId={threadId} id={ref.id} version={ref.version} />;
}

function Card({ threadId, id, version }: { threadId: string; id: string; version: number }) {
  const { detail, gone } = useArtifact(id);
  const title = detail?.artifact.title ?? "Artifact";
  const isDesign = detail?.artifact.kind === "design";
  const screens = detail?.screens;
  const newest = detail === null || detail.artifact.version <= version;
  return (
    <button
      type="button"
      data-testid="artifact-card"
      data-artifact-id={id}
      disabled={gone}
      onClick={() => openArtifact(threadId, id, newest ? undefined : version)}
      className="not-prose my-2 flex w-full max-w-md items-center gap-3 rounded-xl border border-border bg-surface p-3 text-left outline-none transition-colors hover:bg-surface-2 focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-2 text-text-muted">
        <Icon name={kindIcon(detail?.artifact.kind)} aria-hidden />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate text-ui-md font-medium text-text">{title}</span>
        <span className="text-ui-sm text-text-muted">{gone ? "No longer available" : isDesign && newest && screens !== undefined ? `Design · ${screens.drawn < screens.total ? `${screens.drawn} of ` : ""}${screens.total} ${screens.total === 1 ? "screen" : "screens"}` : `${kindLabel(detail?.artifact.kind ?? "page")} · Version ${version}`}</span>
      </span>
      {gone ? null : <span className="shrink-0 text-ui-sm text-text-muted">Open</span>}
    </button>
  );
}
