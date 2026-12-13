import { MACHINES_COPY, type ThreadMoveInfo } from "@aftermath/contracts";

/* The card's agent rows as the drawer says them. Pure. */

const THIS_MAC = MACHINES_COPY.kinds["this-mac"];
const OTHER_MACHINE = "Another machine";

/**
 * Where the card's chat runs: this Mac, unless it moved (or is moving) to another machine; an
 * arriving chat runs here once it lands.
 */
export const machineText = (move: ThreadMoveInfo | undefined): string => {
  const name = move?.peer?.name ?? OTHER_MACHINE;
  if (move?.state === "moved") return name;
  if (move?.state === "moving") return `Moving to ${name}…`;
  return THIS_MAC;
};
