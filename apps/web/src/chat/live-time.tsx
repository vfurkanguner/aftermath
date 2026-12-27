import { isRemoteWindow } from "@/remote/remote-config";
import { useElapsed } from "./turn-chrome";

/** 0:06, 1:18, 1:02:09. */
export const clock = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  const two = (n: number): string => String(n).padStart(2, "0");
  return m < 60 ? `${m}:${two(s % 60)}` : `${Math.floor(m / 60)}:${two(m % 60)}:${two(s % 60)}`;
};

/** How long something has been going on, counting. Hidden from assistive tech: it sits in a live log. */
export function LiveTime({ id, from, spent = 0 }: { /** Keeps the count over a remount. */ id: string; from: number | undefined; spent?: number }) {
  // A remote window's clock is not the host's: it counts from when it first saw it.
  const elapsed = useElapsed(id, isRemoteWindow() ? undefined : from);
  return (
    <span aria-hidden="true" className="text-status-running">
      {clock(elapsed + spent)}
    </span>
  );
}
