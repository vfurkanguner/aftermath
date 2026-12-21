import { lazyComponent } from "@/lib/lazy-component";
import { useBoardSheet } from "./board-sheets";

const BoardSetupSheet = lazyComponent(() => import("./board-setup-sheet").then((m) => m.BoardSetupSheet));
const NewBoardSheet = lazyComponent(() => import("./new-board-sheet").then((m) => m.NewBoardSheet));

/** The New board and Board setup sheets (`board-sheets.ts`), mounted once at the app's root. */
export function BoardSheets() {
  const sheet = useBoardSheet();
  if (sheet === null) return null;
  if (sheet.kind === "new") return <NewBoardSheet />;
  // Keyed: another project (or template) starts a fresh setup.
  return <BoardSetupSheet key={`${sheet.projectId}:${sheet.template ?? ""}`} projectId={sheet.projectId} template={sheet.template} />;
}
