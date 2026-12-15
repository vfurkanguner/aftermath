import type { TeamRequestFailed } from "@aftermath/contracts";
import { useState } from "react";
import { shareBoard, useBoardSharing } from "@/data/board-sharing";
import { call } from "@/data/connection";
import { pushNoticeToast } from "@/board/toast-store";
import { openSettingsTab } from "@/settings/settings-store";
import { type OpenSignal, useOpenSignal } from "../open-signal";
import { ShareBoardDialog, type ShareResult } from "./share-board-dialog";
import { initialFromShared, type SharePlan, type Workspace, workspacesFromTeams } from "./share-plan";

/*
 * The Share board dialog as the board mounts it, opened from the `…` menu ("Share board…"). Each
 * opening reads the signed-in account's organizations from the auth Worker (`GetTeams`), then
 * shows the dialog: those organizations and Personal, or, signed out, a dialog that asks to sign
 * in. Share board makes the organization's board for the project's repo (`ShareBoard`), and the
 * board's header shows it shared. A shared board reopens on its organization and saved options.
 */

export const SHARE_BUTTON_COPY = {
  teamsFailed: (why: string) => `Your organizations couldn't be read (${why}). You can still create one.`,
} as const;

interface Loaded {
  readonly signedIn: boolean;
  readonly workspaces: readonly Workspace[];
  readonly me?: { readonly name: string; readonly email?: string };
  readonly notice: string | null;
}

const PERSONAL_ONLY: readonly Workspace[] = [{ kind: "personal" }];

/** The account's organizations (or why not), as the dialog takes them. */
export const loadShareWorkspaces = async (): Promise<Loaded> => {
  const r = await call((c) => c.GetTeams({}));
  if (!r.ok) {
    const failure = r.error as Partial<TeamRequestFailed> | undefined;
    if (failure?.reason === "not-signed-in") return { signedIn: false, workspaces: PERSONAL_ONLY, notice: null };
    const why = failure?.message?.trim() || "no answer";
    return { signedIn: true, workspaces: PERSONAL_ONLY, notice: SHARE_BUTTON_COPY.teamsFailed(why.replace(/\.$/, "")) };
  }
  if (r.value === null) return { signedIn: false, workspaces: PERSONAL_ONLY, notice: null };
  const email = r.value.email ?? undefined;
  return {
    signedIn: true,
    workspaces: workspacesFromTeams(r.value.teams),
    ...(email === undefined ? {} : { me: { name: email, email } }),
    notice: null,
  };
};

/** The plan as `ShareBoard` takes it. Personal is never shared (the dialog keeps its button off). */
export const shareRequestOf = (plan: SharePlan) => ({
  to: plan.where.kind === "org" ? { teamId: plan.where.id } : { newOrgName: plan.where.kind === "new" ? plan.where.name : "" },
  invites: plan.invites,
  options: { openToOrg: plan.openToOrg, agentPickup: plan.agentPickup, mergeApprovers: plan.mergeApprovers },
});

export function ShareBoardButton({ projectId, signal }: { projectId: string; signal: OpenSignal }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [open, setOpen] = useState(false);
  const sharing = useBoardSharing(projectId);
  useOpenSignal(signal, () => {
    // The dialog shows once the organizations are read, so it opens on the right choice.
    void loadShareWorkspaces().then((l) => {
      setLoaded(l);
      setOpen(true);
    });
  });
  const shared = sharing?.mode === "shared" && sharing.board !== null ? sharing.board : null;
  const onShare = async (plan: SharePlan): Promise<ShareResult> => {
    const r = await shareBoard(projectId, shareRequestOf(plan));
    if (!r.ok) return r;
    if (r.note !== null) pushNoticeToast(r.note);
    return { ok: true };
  };
  return (
    <ShareBoardDialog
      open={open && loaded !== null}
      onOpenChange={setOpen}
      workspaces={loaded?.workspaces ?? PERSONAL_ONLY}
      signedIn={loaded?.signedIn ?? false}
      onSignIn={() => openSettingsTab("accounts")}
      notice={loaded?.notice ?? null}
      onShare={onShare}
      {...(loaded?.me === undefined ? {} : { me: loaded.me })}
      {...(shared === null ? {} : { repo: shared.remote, initial: initialFromShared(shared.orgId, sharing?.options) })}
    />
  );
}
