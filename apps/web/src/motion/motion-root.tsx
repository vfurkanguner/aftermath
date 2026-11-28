import { MotionConfig } from "motion/react";
import type { ReactNode } from "react";
import { MOTION_BASE_MS, MOTION_EASING_BEZIER } from "./tokens";

/** The app's motion defaults: every `motion` component honours the owner's "Reduce motion". */
export function MotionRoot({ children }: { children: ReactNode }) {
  return (
    <MotionConfig
      reducedMotion="user"
      transition={{ duration: MOTION_BASE_MS / 1000, ease: [...MOTION_EASING_BEZIER] }}
    >
      {children}
    </MotionConfig>
  );
}
