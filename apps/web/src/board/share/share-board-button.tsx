import type { TeamRequestFailed } from "@aftermath/contracts";
import { useEffect, useRef, useState } from "react";
import { waitForSignIn } from "@/org/org-sheets";
import { syncTeams } from "@/org/org-sync";
import { shareBoard, useBoardSharing } from "@/data/board-sharing";
import { call } from "@/data/connection";
import { pushNoticeToast } from "@/board/toast-store";
import { openSettingsTab } from "@/settings/settings-store";
import { type OpenSignal, useOpenSignal } from "../open-signal";
import { ShareBoardDialog, type ShareResult } from "./share-board-dialog";
import { initialFromShared, type SharePlan, type Workspace, workspacesFromTeams } from "./share-plan";

/*
 * The Share board dialog as the board mounts it, opened from the `…` menu ("Share board…"). Each
 * opening shows the dialog at once ("Reading your organizations…"), reads the signed-in account's
 * organizations from the auth Worker (`GetTeams`; a reply to an older opening is dropped), then
 * shows those organizations and Personal, or, signed out, a dialog that asks to sign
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
  syncTeams(r.value.teams);
  const email = r.value.email ?? undefined;
  return {
    signedIn: true,
    workspaces: workspacesFromTeams(r.value.teams),
    ...(email === undefined ? {} : { me: { name: email, email } }),
    notice: null,
  };
};

/**
 * The plan as `ShareBoard` takes it. Personal is never shared (the dialog keeps its button off). A
 * new organization that an earlier, failed attempt already made (`made`: name → its id) is shared
 * to, never made twice.
 */
export const shareRequestOf = (plan: SharePlan, made: ReadonlyMap<string, string> = new Map()) => ({
  to:
    plan.where.kind === "org"
      ? { teamId: plan.where.id }
      : plan.where.kind === "new" && made.has(plan.where.name)
        ? { teamId: made.get(plan.where.name)! }
        : { newOrgName: plan.where.kind === "new" ? plan.where.name : "" },
  invites: plan.invites,
  options: { openToOrg: plan.openToOrg, agentPickup: plan.agentPickup, mergeApprovers: plan.mergeApprovers },
});

/**
 * `signal` opens it from a menu; `openAtOnce` when it is mounted to be open (Share a project from an
 * organization), with `orgId` the organization it starts on. `onClosed` runs when it has closed.
 */
export function ShareBoardButton({
  projectId,
  signal,
  openAtOnce = false,
  orgId,
  onClosed,
}: {
  projectId: string;
  signal: OpenSignal;
  openAtOnce?: boolean;
  orgId?: string;
  onClosed?: () => void;
}) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [open, setOpen] = useState(false);
  const sharing = useBoardSharing(projectId);
  /** Each opening's number: a reply to an earlier opening (or one closed since) is dropped. */
  const opening = useRef(0);
  /** New organizations a failed share already made, by name: a retry shares to them. */
  const made = useRef(new Map<string, string>());
  const openIt = (): void => {
    opening.current += 1;
    const mine = opening.current;
    setLoaded(null);
    setOpen(true);
    void loadShareWorkspaces().then((l) => {
      if (mine === opening.current) setLoaded(l);
    });
  };
  useOpenSignal(signal, openIt);
  const atOnce = useRef(openAtOnce ? openIt : null);
  useEffect(() => atOnce.current?.(), []);
  const onOpenChange = (next: boolean): void => {
    if (!next) opening.current += 1;
    setOpen(next);
    if (!next) onClosed?.();
  };
  const shared = sharing?.mode === "shared" && sharing.board !== null ? sharing.board : null;
  const onShare = async (plan: SharePlan): Promise<ShareResult> => {
    const r = await shareBoard(projectId, shareRequestOf(plan, made.current));
    if (!r.ok) {
      if (r.madeTeamId !== undefined && plan.where.kind === "new") made.current.set(plan.where.name, r.madeTeamId);
      return { ok: false, error: r.error };
    }
    if (r.note !== null) pushNoticeToast(r.note);
    return { ok: true };
  };
  return (
    <ShareBoardDialog
      open={open}
      onOpenChange={onOpenChange}
      loading={loaded === null}
      workspaces={loaded?.workspaces ?? PERSONAL_ONLY}
      signedIn={loaded?.signedIn ?? false}
      onSignIn={() => {
        waitForSignIn({ kind: "share", projectId, ...(orgId === undefined ? {} : { orgId }) });
        openSettingsTab("accounts");
      }}
      notice={loaded?.notice ?? null}
      onShare={onShare}
      {...(orgId === undefined ? {} : { startOn: orgId })}
      {...(loaded?.me === undefined ? {} : { me: loaded.me })}
      {...(shared === null ? {} : { repo: shared.remote, initial: initialFromShared(shared.orgId, sharing?.options) })}
    />
  );
}
