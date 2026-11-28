import type { ReactNode } from "react";

/**
 * Phase 10 wave-A stub: renders its children unchanged, so mounting it changes nothing earlier
 * phases render. T4 makes it the app's `MotionConfig reducedMotion="user"`.
 */
export function MotionRoot({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
