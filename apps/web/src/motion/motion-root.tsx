import type { ReactNode } from "react";

/**
 * The app's motion root. Motion preferences live in CSS tokens (`@media (prefers-reduced-motion)`
 * and `[data-motion="reduced"]`) and `motion/reduced.ts`, so this stays a zero-dependency wrapper.
 */
export function MotionRoot({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
