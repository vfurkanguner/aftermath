import { type Artifact, type DesignTweak, designValues, type GrantedDesign, type GrantedScreen, pageOf, pagesOf } from "@aftermath/contracts";
import { type RefObject, useEffect, useRef, useState } from "react";
import { kindIcon } from "@/artifacts/gallery-view";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { canRender, frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import { boundsOf, type CanvasView, fitView, type Size } from "./canvas-view";
import { withTweaks } from "./design-pick";

/*
 * A small live picture of an artifact: its first screens side by side, or the top of its page. The
 * frames are the canvas's own (no network, no input), made only once the picture is on screen.
 */

/** The width a page is laid out at before it is scaled down. */
const PAGE_WIDTH = 1200;
const SCREENS_SHOWN = 3;

/** The element's size once it came on screen; null before. */
export const useSeenSize = (ref: RefObject<HTMLElement | null>): Size | null => {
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
export function ScreenPicture({ screen, scale, tweaks }: { screen: GrantedScreen; scale: number; tweaks: readonly DesignTweak[] }) {
  const src = screen.url === null ? null : frameSrc(screen.url);
  return (
    <div className="overflow-hidden rounded-md bg-surface-2" style={{ width: screen.width * scale, height: screen.height * scale }}>
      {src === null ? null : (
        <div className="pointer-events-none origin-top-left" style={{ width: screen.width, height: screen.height, transform: `scale(${scale})` }}>
          <SandboxedFrame src={withTweaks(src, tweaks)} title={screen.name} height="100%" eager inert />
        </div>
      )}
    </div>
  );
}

/** The first drawn screens of the first page that has any. */
const firstScreens = (design: GrantedDesign): GrantedDesign => {
  const drawn = design.screens.filter((s) => s.rev !== null && s.hidden !== true);
  const page = pagesOf(design).find((p) => drawn.some((s) => pageOf(design, s) === p.id));
  return { ...design, screens: drawn.filter((s) => pageOf(design, s) === page?.id).slice(0, SCREENS_SHOWN) };
};

export function ArtifactPreview({ artifact }: { artifact: Artifact }) {
  const box = useRef<HTMLDivElement>(null);
  const size = useSeenSize(box);
  const seen = size !== null;
  const [shown, setShown] = useState<{ readonly page: string | null } | GrantedDesign | null>(null);
  const { id, kind, version, updatedMs } = artifact;
  useEffect(() => {
    if (!seen || !canRender()) return;
    let stale = false;
    const read =
      kind === "design"
        ? call((c) => c.GetDesign({ id, version })).then((r) => (r.ok ? firstScreens(r.value) : { pages: [], tweaks: [], guides: [], screens: [] }))
        : call((c) => c.GrantArtifact({ id, version })).then((r) => ({ page: r.ok ? frameSrc(r.value.url) : null }));
    void read.then((next) => {
      if (!stale) setShown(next);
    });
    return () => {
      stale = true;
    };
  }, [seen, id, kind, version, updatedMs]);
  const screens = shown !== null && "screens" in shown ? shown.screens : [];
  const tweaks = shown !== null && "screens" in shown ? designValues(shown) : [];
  const bounds = boundsOf(screens);
  const view: CanvasView | null = bounds === null || size === null || size.width === 0 ? null : fitView(bounds, size);
  const page = shown !== null && "page" in shown ? shown.page : null;
  const pageScale = size === null ? 0 : size.width / PAGE_WIDTH;
  return (
    <div ref={box} aria-hidden data-testid="artifact-preview" className={`pointer-events-none relative size-full overflow-hidden ${kind === "design" ? "design-canvas" : "bg-surface"}`}>
      {view !== null ? (
        screens.map((s) => (
          <div key={`${s.id}@${s.rev}`} className="absolute" style={{ left: view.x + s.x * view.scale, top: view.y + s.y * view.scale }}>
            <ScreenPicture screen={s} tweaks={tweaks} scale={view.scale} />
          </div>
        ))
      ) : page !== null && size !== null && pageScale > 0 ? (
        <div className="origin-top-left" style={{ width: PAGE_WIDTH, height: size.height / pageScale, transform: `scale(${pageScale})` }}>
          <SandboxedFrame key={page} src={page} title={artifact.title} height="100%" eager inert />
        </div>
      ) : (
        <div className="flex size-full items-center justify-center text-text-muted">
          <Icon name={kindIcon(kind)} size="lg" />
        </div>
      )}
    </div>
  );
}
