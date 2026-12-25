import { useEffect, useRef } from "react";
import { voiceDots, type VoiceSphereState } from "./voice-sphere-dots";

/*
 * Voice mode's sphere (Voice-mode*.dc.html): a ball of dots that swells with the voice it hears,
 * dims to one passing band while the agent works, and moves with the reply while it is read. Drawn
 * on a canvas (640 dots a frame); still under reduced motion.
 */

const WIDTH = 240;
const HEIGHT = 220;

const reducedMotion = (): boolean =>
  typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export function VoiceSphere({ state, level }: { readonly state: VoiceSphereState; /** The microphone's level, 0 to 1. */ readonly level: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const heard = useRef(level);
  useEffect(() => {
    heard.current = level;
  }, [level]);
  useEffect(() => {
    const el = canvas.current;
    const g = el?.getContext("2d") ?? null;
    if (el === null || g === null) return;
    const still = reducedMotion();
    const start = performance.now();
    let frame = 0;
    /** The level the ball shows: it follows the voice without jumping. */
    let shown = 0;
    const draw = (now: number): void => {
      const scale = window.devicePixelRatio || 1;
      if (el.width !== WIDTH * scale) {
        el.width = WIDTH * scale;
        el.height = HEIGHT * scale;
      }
      shown += (Math.min(1, heard.current) - shown) * 0.18;
      g.setTransform(scale, 0, 0, scale, (WIDTH / 2) * scale, (HEIGHT / 2) * scale);
      g.clearRect(-WIDTH / 2, -HEIGHT / 2, WIDTH, HEIGHT);
      g.fillStyle = getComputedStyle(el).color;
      for (const dot of voiceDots(state, still ? 0 : (now - start) / 1000, shown)) {
        g.globalAlpha = dot.alpha;
        g.beginPath();
        g.arc(dot.x, dot.y, dot.r, 0, Math.PI * 2);
        g.fill();
      }
      if (!still) frame = requestAnimationFrame(draw);
    };
    draw(start);
    return () => cancelAnimationFrame(frame);
  }, [state]);
  return <canvas ref={canvas} data-testid="voice-sphere" data-state={state} aria-hidden="true" width={WIDTH} height={HEIGHT} className="h-55 w-60 text-text" />;
}
