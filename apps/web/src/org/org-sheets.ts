import { useSyncExternalStore } from "react";

/*
 * Which organization sheet is open, and where an invite was asked from. The workspace menu, an empty
 * organization and Settings › Organization open them; `OrgSheets` draws them once, at the app's root.
 */
export type OrgSheet =
  | { readonly kind: "create" }
  /** `orgId`: the organization it starts on. `projectId`: the project, else the sheet asks for one. */
  | { readonly kind: "share"; readonly orgId?: string; readonly projectId?: string }
  | null;

interface State {
  readonly sheet: OrgSheet;
  /** The organization whose Invite dialog Settings should open, once it shows. */
  readonly inviteTo: string | null;
  /** The sheet that waits for a sign-in: it opens again once the account is signed in. */
  readonly afterSignIn: OrgSheet;
}

let state: State = { sheet: null, inviteTo: null, afterSignIn: null };
const listeners = new Set<() => void>();
const set = (next: Partial<State>): void => {
  state = { ...state, ...next };
  for (const l of listeners) l();
};

export const openCreateOrganization = (): void => set({ sheet: { kind: "create" }, afterSignIn: null });
/** Share a project: into `orgId` when given; asks which project when `projectId` is not. */
export const openShareProject = (to: { readonly orgId?: string; readonly projectId?: string } = {}): void => set({ sheet: { kind: "share", ...to }, afterSignIn: null });
export const closeOrgSheet = (): void => set({ sheet: null });

export const askToInvite = (orgId: string): void => set({ inviteTo: orgId });
export const inviteAnswered = (): void => set({ inviteTo: null });

/** The sheet closes while the person signs in, and comes back when they have. */
export const waitForSignIn = (sheet: OrgSheet): void => set({ sheet: null, afterSignIn: sheet });
export const resumeAfterSignIn = (): boolean => {
  if (state.afterSignIn === null) return false;
  set({ sheet: state.afterSignIn, afterSignIn: null });
  return true;
};

export const orgSheetsNow = (): State => state;
export const useOrgSheets = (): State =>
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => state,
  );
