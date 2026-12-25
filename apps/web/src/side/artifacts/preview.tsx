import type { Artifact, GrantedScreen } from "@aftermath/contracts";
import { type RefObject, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { canRender, frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { boundsOf, type CanvasView, fitView, type Size } from "./canvas-view";

/*
 * A small live picture of an artifact: its first screens side by side, or the top of its page. The
 * frames are the canvas's own (no network, no input), made only once the picture is on screen.
 */

/** The width a page is laid out at before it is scaled down. */
const PAGE_WIDTH = 1200;
const SCREENS_SHOWN = 3;

/** The element's size once it came on screen; null before. */
const useSeenSize = (ref: RefObject<HTMLElement | null>): Size | null => {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const measure = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    const seen = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        measure.observe(el);
      },
      { rootMargin: "200px" },
    );
    seen.observe(el);
    return () => {
      seen.disconnect();
      measure.disconnect();
    };
  }, [ref]);
  return size;
};

/** One drawn screen, scaled to `width`. */
export function ScreenPicture({ screen, scale }: { screen: GrantedScreen; scale: number }) {
  const src = screen.url === null ? null : frameSrc(screen.url);
  return (
    <div className="overflow-hidden rounded-md bg-surface-2" style={{ width: screen.width * scale, height: screen.height * scale }}>
      {src === null ? null : (
        <div className="pointer-events-none origin-top-left" style={{ width: screen.width, height: screen.height, transform: `scale(${scale})` }}>
          <SandboxedFrame src={src} title={screen.name} height="100%" eager inert />
        </div>
      )}
    </div>
  );
}

export function ArtifactPreview({ artifact }: { artifact: Artifact }) {
  const box = useRef<HTMLDivElement>(null);
  const size = useSeenSize(box);
  const seen = size !== null;
  const [shown, setShown] = useState<{ readonly page: string | null } | { readonly screens: readonly GrantedScreen[] } | null>(null);
  const { id, kind, version, updatedMs } = artifact;
  useEffect(() => {
    if (!seen || !canRender()) return;
    let stale = false;
    const read =
      kind === "design"
        ? call((c) => c.GetDesign({ id, version })).then((r) => ({ screens: r.ok ? r.value.filter((s) => s.rev !== null).slice(0, SCREENS_SHOWN) : [] }))
        : call((c) => c.GrantArtifact({ id, version })).then((r) => ({ page: r.ok ? frameSrc(r.value.url) : null }));
    void read.then((next) => {
      if (!stale) setShown(next);
    });
    return () => {
      stale = true;
    };
  }, [seen, id, kind, version, updatedMs]);
  const screens = shown !== null && "screens" in shown ? shown.screens : [];
  const bounds = boundsOf(screens);
  const view: CanvasView | null = bounds === null || size === null || size.width === 0 ? null : fitView(bounds, size);
  const page = shown !== null && "page" in shown ? shown.page : null;
  const pageScale = size === null ? 0 : size.width / PAGE_WIDTH;
  return (
    <div ref={box} aria-hidden data-testid="artifact-preview" className={`pointer-events-none relative size-full overflow-hidden ${kind === "design" ? "design-canvas" : "bg-surface"}`}>
      {view !== null ? (
        screens.map((s) => (
          <div key={`${s.id}@${s.rev}`} className="absolute" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
            <ScreenPicture screen={s} scale={view.scale} />
          </div>
        ))
      ) : page !== null && size !== null && pageScale > 0 ? (
        <div className="origin-top-left" style={{ width: PAGE_WIDTH, height: size.height / pageScale, transform: `scale(${pageScale})` }}>
          <SandboxedFrame key={page} src={page} title={artifact.title} height="100%" eager inert />
        </div>
      ) : (
        <div className="flex size-full items-center justify-center text-text-muted">
          <Icon name={kind === "design" ? "design" : "artifact"} size="lg" />
        </div>
      )}
    </div>
  );
}
