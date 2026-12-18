import type { TeamInviteLinkPreview } from "@aftermath/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { pushNoticeToast } from "@/board/toast-store";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import { call } from "@/data/connection";
import { useSignIn } from "@/settings/sign-in-section";
import { openSettingsTab, useSettingsTab } from "@/settings/settings-store";
import { APP_LINK_COPY, appLinkNotice, joinFailureOf, joinLine, openJoinedOrganization } from "./join-link-model";

/*
 * UI v3 P8e: the sheet an `aftermath://join/<token>` link opens. The desktop shell checked the link
 * and hands over the token only; this asks the cloud what joining gives and shows it: the
 * organization's name and logo, the role, the expiry and what that role may and may not do. It joins
 * only on Join. Signed out, it asks for a sign-in and carries on once there is one. A link that is
 * no good says so; any other link only gets a notice. It never shows over Settings: it waits for
 * Settings to close. Mounted once, in the shell root.
 */

type Sheet =
  | { readonly phase: "loading"; readonly token: string }
  /** Signed out: asks to sign in; `away` while Settings is open for it (the sheet is hidden). */
  | { readonly phase: "sign-in"; readonly token: string; readonly away: boolean }
  | { readonly phase: "preview"; readonly token: string; readonly view: TeamInviteLinkPreview; readonly busy: boolean; readonly error: string | null }
  | { readonly phase: "error"; readonly token: string; readonly message: string; readonly invalid: boolean };

export function AppLinkHost() {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  // The newest link wins: an answer for an older one is dropped.
  const current = useRef<string | null>(null);
  const { state: auth } = useSignIn();
  // Never over Settings (signing in happens there): the sheet waits until it closes.
  const settingsOpen = useSettingsTab() !== null;

  const preview = useCallback((token: string) => {
    current.current = token;
    setSheet({ phase: "loading", token });
    void call((c) => c.PreviewTeamInviteLink({ link: token })).then((r) => {
      if (current.current !== token) return;
      if (r.ok) return setSheet({ phase: "preview", token, view: r.value, busy: false, error: null });
      const failure = joinFailureOf(r.error);
      if (failure.kind === "sign-in") return setSheet({ phase: "sign-in", token, away: false });
      setSheet({ phase: "error", token, message: failure.message, invalid: failure.kind === "invalid" });
    });
  }, []);

  useEffect(() => {
    const listen = window.aftermathShell?.onAppLink;
    if (listen === undefined) return;
    return listen((event) => {
      if (event.kind === "join") return preview(event.token);
      const notice = appLinkNotice(event);
      if (notice !== null) pushNoticeToast(notice);
    });
  }, [preview]);

  // Signed in meanwhile (signed out → in): carry on with the waiting link. Only on that change, so a
  // sign-in the cloud no longer takes (a stale token) does not ask again and again.
  const signedIn = auth.signedIn;
  const waiting = sheet?.phase === "sign-in" ? sheet.token : null;
  const wasSignedIn = useRef(signedIn);
  useEffect(() => {
    const became = signedIn && !wasSignedIn.current;
    wasSignedIn.current = signedIn;
    if (became && waiting !== null) preview(waiting);
  }, [signedIn, waiting, preview]);

  const close = () => {
    current.current = null;
    setSheet(null);
  };
  const join = (token: string, view: TeamInviteLinkPreview) => {
    setSheet({ phase: "preview", token, view, busy: true, error: null });
    void call((c) => c.JoinTeamByLink({ link: token })).then((r) => {
      // A join that went through always shows, even if a newer link replaced this sheet meanwhile.
      if (r.ok) {
        openJoinedOrganization(r.value.teamId, view);
        pushNoticeToast(APP_LINK_COPY.joined(view.name), "done");
        if (current.current === token) close();
        return;
      }
      if (current.current !== token) return;
      const failure = joinFailureOf(r.error);
      if (failure.kind === "sign-in") return setSheet({ phase: "sign-in", token, away: false });
      if (failure.kind === "invalid") return setSheet({ phase: "error", token, message: failure.message, invalid: true });
      setSheet({ phase: "preview", token, view, busy: false, error: failure.message });
    });
  };

  const open = sheet !== null && !settingsOpen && !(sheet.phase === "sign-in" && sheet.away);
  return (
    // While a join is on its way the sheet stays (Escape and a click outside do nothing).
    <Dialog open={open} onOpenChange={(next) => (next || (sheet?.phase === "preview" && sheet.busy) ? undefined : close())}>
      {sheet === null ? null : (
        <DialogContent data-testid="app-link-join" data-phase={sheet.phase} className="sm:max-w-110">
          {sheet.phase === "loading" ? (
            <DialogHeader>
              <DialogTitle>Invite link</DialogTitle>
              <DialogDescription data-testid="app-link-join-loading">Checking the invite…</DialogDescription>
            </DialogHeader>
          ) : null}
          {sheet.phase === "sign-in" ? (
            <>
              <DialogHeader>
                <DialogTitle>Sign in to join</DialogTitle>
                <DialogDescription data-testid="app-link-join-sign-in-note">{APP_LINK_COPY.signIn}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button type="button" variant="secondary" data-testid="app-link-join-cancel" onClick={close}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  data-testid="app-link-join-sign-in"
                  onClick={() => {
                    setSheet({ ...sheet, away: true });
                    openSettingsTab("accounts");
                  }}
                >
                  Sign in
                </Button>
              </DialogFooter>
            </>
          ) : null}
          {sheet.phase === "error" ? (
            <>
              <DialogHeader>
                <DialogTitle>{sheet.invalid ? "This invite link can't be used" : "Couldn't open the invite"}</DialogTitle>
                <DialogDescription data-testid="app-link-join-error" data-invalid={sheet.invalid ? "true" : undefined}>
                  {sheet.message}
                </DialogDescription>
              </DialogHeader>
              <DialogFooter>
                {sheet.invalid ? null : (
                  <Button type="button" variant="secondary" data-testid="app-link-join-retry" onClick={() => preview(sheet.token)}>
                    Try again
                  </Button>
                )}
                <Button type="button" variant="primary" data-testid="app-link-join-close" onClick={close}>
                  Close
                </Button>
              </DialogFooter>
            </>
          ) : null}
          {sheet.phase === "preview" ? <PreviewBody sheet={sheet} onJoin={() => join(sheet.token, sheet.view)} onClose={close} /> : null}
        </DialogContent>
      )}
    </Dialog>
  );
}

function PreviewBody({ sheet, onJoin, onClose }: { readonly sheet: Extract<Sheet, { phase: "preview" }>; readonly onJoin: () => void; readonly onClose: () => void }) {
  const { view } = sheet;
  return (
    <>
      <DialogHeader>
        <span className="flex items-center gap-3">
          <span
            data-testid="app-link-join-logo"
            data-logo={view.logo === undefined ? undefined : "true"}
            aria-hidden="true"
            className="inline-flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-tint-fill text-ui-lg font-semibold text-tint-foreground"
          >
            {view.logo === undefined ? view.name.slice(0, 1).toUpperCase() : <img src={view.logo} alt="" draggable={false} className="size-full object-cover" />}
          </span>
          <DialogTitle data-testid="app-link-join-name">{view.member ? APP_LINK_COPY.already(view.name) : APP_LINK_COPY.title(view.name)}</DialogTitle>
        </span>
        <DialogDescription data-testid="app-link-join-line">{joinLine(view, Date.now())}</DialogDescription>
      </DialogHeader>
      {view.member ? null : (
        <div className="flex flex-col gap-2">
          <span className="text-ui-sm text-text-muted">If you join, you can</span>
          <ul data-testid="app-link-join-allows" className="flex flex-col gap-1">
            {view.consent.allows.map((line) => (
              <li key={line} className="flex items-start gap-2 text-ui-base text-text">
                <Icon name="check" size="sm" className="mt-0.5 shrink-0 text-status-success" />
                {line}
              </li>
            ))}
          </ul>
          <span className="text-ui-sm text-text-muted">You cannot</span>
          <ul className="flex flex-col gap-1">
            {view.consent.doesNotAllow.map((line) => (
              <li key={line} className="flex items-start gap-2 text-ui-base text-text">
                <Icon name="close" size="sm" className="mt-0.5 shrink-0 text-text-muted" />
                {line}
              </li>
            ))}
          </ul>
        </div>
      )}
      {sheet.error === null ? null : (
        <p data-testid="app-link-join-failed" role="alert" className="text-ui-sm text-status-danger">
          {sheet.error}
        </p>
      )}
      <DialogFooter>
        <Button type="button" variant="secondary" data-testid="app-link-join-cancel" disabled={sheet.busy} onClick={onClose}>
          {view.member ? "Close" : "Cancel"}
        </Button>
        {view.member ? (
          <Button
            type="button"
            variant="primary"
            data-testid="app-link-join-open"
            onClick={() => {
              openJoinedOrganization(view.teamId, view);
              onClose();
            }}
          >
            Open {view.name}
          </Button>
        ) : (
          <Button type="button" variant="primary" data-testid="app-link-join-confirm" disabled={sheet.busy} onClick={onJoin}>
            {sheet.busy ? "Joining…" : `Join ${view.name}`}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
