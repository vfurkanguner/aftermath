import { BoardSetupSheet } from "./board-setup-sheet";
import { useBoardSheet } from "./board-sheets";
import { NewBoardSheet } from "./new-board-sheet";

/** The New board and Board setup sheets (`board-sheets.ts`), mounted once at the app's root. */
export function BoardSheets() {
  const sheet = useBoardSheet();
  if (sheet === null) return null;
  if (sheet.kind === "new") return <NewBoardSheet />;
  // Keyed: another project (or template) starts a fresh setup.
  return <BoardSetupSheet key={`${sheet.projectId}:${sheet.template ?? ""}`} projectId={sheet.projectId} template={sheet.template} />;
}
