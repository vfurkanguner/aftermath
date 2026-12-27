import { type DesignBuild, designValues, type GrantedDesign } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { useArtifact } from "@/data/artifacts";
import { call } from "@/data/connection";
import { canRender } from "@/frames/sandboxed-frame";
import { openArtifact } from "@/side/artifacts/artifact-reveal";
import { ScreenPicture, useSeenSize } from "@/side/artifacts/preview";

/* In the message that handed a design to the agent: the first screens it was given, and the way to them. */

const SHOWN = 3;
const PICTURE_WIDTH = 58;
const PICTURE_HEIGHT = 76;

export function DesignBuildCard({ threadId, build }: { threadId: string; build: DesignBuild }) {
  const { artifactId, version, screenIds } = build;
  const { detail, gone } = useArtifact(artifactId);
  const box = useRef<HTMLSpanElement>(null);
  const seen = useSeenSize(box) !== null;
  const [design, setDesign] = useState<GrantedDesign | null>(null);
  useEffect(() => {
    if (!seen || !canRender()) return;
    let stale = false;
    void call((c) => c.GetDesign({ id: artifactId, version })).then((r) => {
      if (!stale && r.ok) setDesign(r.value);
    });
    return () => {
      stale = true;
    };
  }, [seen, artifactId, version]);
  const screens = (design?.screens ?? []).filter((s) => s.rev !== null && screenIds.includes(s.id)).slice(0, SHOWN);
  const tweaks = design === null ? [] : designValues(design);
  const newest = detail === null || detail.artifact.version <= version;
  return (
    <div className="-mx-2 -mt-1">
      <button
        type="button"
        data-testid="design-build-card"
        data-artifact-id={artifactId}
        disabled={gone}
        onClick={() => openArtifact(threadId, artifactId, newest ? undefined : version)}
        className="flex w-80 max-w-full items-center gap-3.5 rounded-lg bg-bg p-3 text-left outline-none transition-colors hover:bg-surface focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
      >
        <span ref={box} aria-hidden className="flex shrink-0">
          {screens.length === 0 ? (
            <span className="flex size-9 items-center justify-center rounded-lg bg-surface-2 text-text-muted">
              <Icon name="design" />
            </span>
          ) : (
            screens.map((s) => (
              <span key={s.id} className="relative block overflow-hidden rounded-md bg-surface-2 ring-2 ring-bg not-first:-ml-8.5" style={{ width: PICTURE_WIDTH, height: PICTURE_HEIGHT }}>
                <ScreenPicture screen={s} tweaks={tweaks} scale={PICTURE_WIDTH / s.width} />
              </span>
            ))
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-ui-md font-medium text-text">{build.title}</span>
          <span className="text-ui-sm text-text-muted">{gone ? "No longer available" : `${screenIds.length} ${screenIds.length === 1 ? "screen" : "screens"}, version ${version}`}</span>
        </span>
        {gone ? null : <Icon name="chevronRight" size="sm" className="text-text-muted" aria-hidden />}
      </button>
    </div>
  );
}
