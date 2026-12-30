import type { Machine } from "@aftermath/contracts";

/** What the card of a cloud machine shows (`cloud-card.tsx`): how the machine is, or a thread on its way. */
export type CloudLook = "setup" | "waking" | "ready" | "asleep" | "wake-failed" | "failed" | "hours" | "package" | "moving" | "back";

/** A cloud host that is not up, as its card shows it; null: it is up, being removed, or no cloud host. */
export const lookOf = (m: Machine | null | undefined): CloudLook | null => {
  const cloud = m?.cloud;
  if (m == null || cloud == null) return null;
  switch (cloud.state) {
    case "running":
    case "removing":
      return null;
    case "waking":
      return m.lastSeenAt === null ? "setup" : "waking";
    case "wake_failed":
      return "wake-failed";
    case "failed":
      return "failed";
    case "asleep":
      return cloud.held ?? "asleep";
  }
};

/** The same for a thread that waits for it to start: asleep, it is about to wake. */
export const startLookOf = (m: Machine | null | undefined): CloudLook => {
  const look = lookOf(m);
  return look === null || look === "asleep" ? "waking" : look;
};
