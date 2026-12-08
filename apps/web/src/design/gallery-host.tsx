import { lazy, Suspense, useEffect, useState } from "react";
import { DIAGNOSTICS_ENABLED } from "@/diagnostics-gate";

/*
 * The design-system gallery (UI 0): every primitive of `components/ui` on one sheet, so the UI
 * audit (`phase-10-audit`) and the design-system E2E can check them in every theme. Diagnostics
 * runs only (never a packaged app): `window.__aftermathGallery(true | false)` opens and closes it.
 * Loaded on first open, so the app's own bundle does not carry it.
 */

const GALLERY_GLOBAL = "__aftermathGallery";
const DesignGallery = lazy(() => import("./gallery").then((m) => ({ default: m.DesignGallery })));

export function DesignGalleryHost() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!DIAGNOSTICS_ENABLED) return;
    Object.defineProperty(window, GALLERY_GLOBAL, { value: (next: boolean) => setOpen(next), configurable: true });
    return () => {
      delete (window as unknown as Record<string, unknown>)[GALLERY_GLOBAL];
    };
  }, []);
  if (!DIAGNOSTICS_ENABLED || !open) return null;
  return (
    <Suspense fallback={null}>
      <DesignGallery onClose={() => setOpen(false)} />
    </Suspense>
  );
}
