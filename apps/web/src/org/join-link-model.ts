import { ROLE_LABELS, type TeamInviteLinkPreview, type TeamRequestFailed } from "@aftermath/contracts";
import { linkExpiresIn } from "@/settings/organization-words";
import { addOrganization, getWorkspaceState, selectWorkspace } from "@/shell/workspace-store";

/*
 * `aftermath://join/<token>` (UI v3 P8e): what the page does with the links the desktop shell hands
 * it (`window.aftermathShell.onAppLink`). The shell checked the token's shape; the page asks the
 * cloud what joining gives (`PreviewTeamInviteLink`), shows it, and joins (`JoinTeamByLink`) only
 * when the person clicks Join. Any other link only gets a notice.
 */

export const APP_LINK_COPY = {
  unsupported: "Aftermath can't open that link. Nothing was changed.",
  invalid: "That invite link isn't valid. Ask the organization for a new one.",
  signIn: "Your invite is kept. After you sign in you see what joining allows, and decide.",
  comeBack: "You come back here after you sign in",
  disconnected: "This window lost its connection to Aftermath. Try again.",
  offline: "Aftermath's server could not be reached. Check your connection and try again.",
  failed: "Something went wrong. Try again.",
  joined: (name: string) => `You joined ${name}.`,
  title: (name: string) => `Join ${name}?`,
  already: (name: string) => `You're already in ${name}`,
  joinAs: (role: TeamInviteLinkPreview["role"]) => `You join as a ${ROLE_LABELS[role]}`,
} as const;

/** The notice for a link the page does not act on, or null for a join link. */
export const appLinkNotice = (event: AppLinkEvent): string | null =>
  event.kind === "unsupported" ? APP_LINK_COPY.unsupported : event.kind === "invalid-join" ? APP_LINK_COPY.invalid : null;

/** Why previewing or joining failed: sign in first, a link that is no good, or another failure. */
export type JoinFailure = { readonly kind: "sign-in" } | { readonly kind: "invalid"; readonly message: string } | { readonly kind: "failed"; readonly message: string };

export const joinFailureOf = (error: unknown): JoinFailure => {
  const e = error as (Omit<Partial<TeamRequestFailed>, "_tag"> & { readonly _tag?: string }) | undefined;
  if (e?._tag === "Disconnected") return { kind: "failed", message: APP_LINK_COPY.disconnected };
  if (e?._tag !== "TeamRequestFailed") return { kind: "failed", message: APP_LINK_COPY.failed };
  if (e.reason === "not-signed-in") return { kind: "sign-in" };
  if (e.reason === "unavailable") return { kind: "failed", message: APP_LINK_COPY.offline };
  // 404: no such link (forged, mistyped); 410: expired, turned off or replaced (the Worker's words); 400: refused here.
  if (e.status === 404 || e.status === 400) return { kind: "invalid", message: APP_LINK_COPY.invalid };
  const said = e.message?.trim();
  const message = said === undefined || said === "" ? APP_LINK_COPY.failed : said;
  return e.status === 410 ? { kind: "invalid", message } : { kind: "failed", message };
};

/** The preview's line under the title: the role and the expiry ("You join as a Member · expires in 7 days"). */
export const joinLine = (view: Pick<TeamInviteLinkPreview, "role" | "expiresAt">, nowMs: number): string => `${APP_LINK_COPY.joinAs(view.role)} · ${linkExpiresIn(view.expiresAt, nowMs)}`;

/** After joining (or for one already joined): this Mac's workspace for it, made if missing, becomes current. */
export const openJoinedOrganization = (teamId: string, view: Pick<TeamInviteLinkPreview, "name" | "logo">): void => {
  if (!getWorkspaceState().organizations.some((o) => o.id === teamId)) {
    addOrganization(view.name, teamId, view.logo === undefined ? {} : { logo: view.logo });
  }
  selectWorkspace(teamId);
};
