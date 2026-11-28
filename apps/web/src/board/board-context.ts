import type { BoardColumn } from "@aftermath/contracts";
import { createContext, useContext } from "react";

/** What a card and its menu ask of the board they sit in. Stable for the board's lifetime. */
export interface BoardActions {
  readonly projectId: string;
  /** A move from the menu: confirms first when it would stop a running agent. */
  requestMove(cardId: string, toColumn: BoardColumn, toIndex: number): void;
  /** Opens the card drawer; closing it focuses the card again. */
  openDrawer(cardId: string): void;
  /** True right after a drag ended: the click that ends a drag does not open the drawer. */
  justDragged(): boolean;
  /** The id of the hidden keyboard instructions every card points at. */
  readonly instructionsId: string;
}

export const BoardActionsContext = createContext<BoardActions | null>(null);

export const useBoardActions = (): BoardActions => {
  const actions = useContext(BoardActionsContext);
  if (actions === null) throw new Error("BoardActionsContext missing");
  return actions;
};
