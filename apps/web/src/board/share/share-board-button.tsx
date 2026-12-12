import { useState } from "react";
import { useProject } from "@/data/store";
import { type OpenSignal, useOpenSignal } from "../open-signal";
import { ShareBoardDialog } from "./share-board-dialog";
import type { Workspace } from "./share-plan";

/*
 * The Share board dialog as the board mounts it, opened from the `…` menu ("Share board…").
 * Organizations come in with the Workspaces card of this goal and sharing itself with the cloud
 * board: until then the list holds Personal (a new organization can still be named) and the last
 * step says shared boards are not available yet.
 */

const WORKSPACES: readonly Workspace[] = [{ kind: "personal" }];

export function ShareBoardButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const project = useProject(projectId);
  const [open, setOpen] = useState(false);
  useOpenSignal(signal, () => setOpen(true));
  return <ShareBoardDialog open={open} onOpenChange={setOpen} boardName={project?.name ?? "Board"} workspaces={WORKSPACES} />;
}
