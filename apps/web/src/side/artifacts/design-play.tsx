import type { DesignTweak, GrantedScreen } from "@aftermath/contracts";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Icon, type IconName } from "@/components/ui/icon";
import { frameSrc, SandboxedFrame } from "@/frames/sandboxed-frame";
import type { Size } from "./canvas-view";
import { saidOf, sendTweaks, withTweaks } from "./design-pick";

/*
 * Play: the design as a prototype, one screen at a time over the whole window. The screen takes
 * input; a link to another screen (`data-go`, `href="<id>.html"`) goes there. The arrows step in the
 * canvas's order. A screen that was visited keeps what was typed in it until Restart.
 */

const ROOM = 48;

/** Where a link leads: a screen's id, one back, or the start; null: nowhere. */
export const playStep = (path: readonly string[], to: string, known: (id: string) => boolean): readonly string[] | null => {
  if (to === "back") return path.length > 1 ? path.slice(0, -1) : null;
  if (to === "restart") return path.slice(0, 1);
  return known(to) && path.at(-1) !== to ? [...path, to] : null;
};

export function DesignPlay({ title, screens, start, tweaks, onClose }: { title: string; screens: readonly GrantedScreen[]; start: string; tweaks: readonly DesignTweak[]; onClose: () => void }) {
  const [path, setPath] = useState<readonly string[]>([start]);
  const [run, setRun] = useState(0);
  const [size, setSize] = useState<Size | null>(null);
  const frames = useRef(new Map<string, HTMLIFrameElement>());
  const first = useRef(tweaks);
  const at = path.at(-1)!;
  const index = screens.findIndex((s) => s.id === at);
  const screen = screens[index];
  const visited = screens.filter((s) => path.includes(s.id));
  const go = useCallback((to: string): void => setPath((p) => playStep(p, to, (id) => screens.some((s) => s.id === id)) ?? p), [screens]);
  const step = (by: 1 | -1): void => {
    const next = screens[index + by];
    if (next !== undefined) go(next.id);
  };
  const restart = (): void => {
    setPath((p) => p.slice(0, 1));
    setRun((n) => n + 1);
  };
  const latest = useRef({ step, onClose, at });
  latest.current = { step, onClose, at };
  useEffect(() => {
    const onMessage = (e: MessageEvent): void => {
      // Only the screen on show is listened to.
      if (e.source === null || e.source !== frames.current.get(latest.current.at)?.contentWindow) return;
      const said = saidOf(e.data);
      if (said === null) return;
      if (said.aftermath === "go") go(said.to);
      else if (said.key === "Escape") latest.current.onClose();
      else latest.current.step(said.key === "ArrowRight" ? 1 : -1);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [go]);
  const stage = useCallback((el: HTMLDivElement | null) => {
    if (el === null) return;
    const watch = new ResizeObserver(() => setSize({ width: el.clientWidth, height: el.clientHeight }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowRight") step(1);
    else if (e.key === "ArrowLeft") step(-1);
    else if (e.key === "r") restart();
    else return;
    e.preventDefault();
  };
  if (screen === undefined) return null;
  const control = (label: string, icon: IconName, testId: string, off: boolean, onClick: () => void) => (
    <Button type="button" variant="ghost" size="icon-sm" aria-label={label} title={label} data-testid={testId} disabled={off} onClick={onClick}>
      <Icon name={icon} />
    </Button>
  );
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent
        data-testid="design-play"
        data-screen={at}
        aria-describedby={undefined}
        onKeyDown={onKeyDown}
        showCloseButton={false}
        className="inset-0 top-0 animate-none! left-0 flex max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none border-0 bg-bg p-0 sm:max-w-none"
      >
        <DialogTitle className="sr-only">Play {title}</DialogTitle>
        <div ref={stage} className="design-canvas relative min-h-0 flex-1 overflow-hidden">
          {size === null
            ? null
            : visited.map((s) => {
                const src = s.url === null ? null : frameSrc(s.url);
                const scale = Math.min(1, (size.width - ROOM) / s.width, (size.height - ROOM) / s.height);
                if (src === null) return null;
                return (
                  <div
                    key={`${s.id} ${run}`}
                    data-testid="design-play-screen"
                    hidden={s.id !== at}
                    className="absolute overflow-hidden rounded-lg border border-border bg-surface shadow-menu"
                    style={{ width: s.width * scale, height: s.height * scale, left: (size.width - s.width * scale) / 2, top: (size.height - s.height * scale) / 2 }}
                  >
                    <div className="origin-top-left" style={{ width: s.width, height: s.height, transform: `scale(${scale})` }}>
                      <SandboxedFrame
                        ref={(el) => {
                          if (el === null) frames.current.delete(s.id);
                          else frames.current.set(s.id, el);
                        }}
                        testId="design-play-frame"
                        src={withTweaks(src, first.current)}
                        title={s.name}
                        height="100%"
                        eager
                        onLoad={() => sendTweaks(frames.current.get(s.id), tweaks)}
                      />
                    </div>
                  </div>
                );
              })}
        </div>
        <div className="flex h-12 shrink-0 items-center gap-1 border-t border-border px-3">
          {control("Back", "arrowLeft", "design-play-back", path.length < 2, () => go("back"))}
          {control("Restart", "undo", "design-play-restart", false, restart)}
          <span data-testid="design-play-name" className="min-w-0 flex-1 truncate text-center text-ui-base text-text">
            {screen.name}
            <span className="ml-2 text-text-muted tabular-nums">
              {index + 1} of {screens.length}
            </span>
          </span>
          {control("Previous screen", "chevronLeft", "design-play-previous", index <= 0, () => step(-1))}
          {control("Next screen", "chevronRight", "design-play-next", index >= screens.length - 1, () => step(1))}
          {control("Close", "close", "design-play-close", false, onClose)}
        </div>
      </DialogContent>
    </Dialog>
  );
}
