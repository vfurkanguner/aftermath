// Injected by the Electron preload; absent in a plain browser.
declare global {
  interface Window {
    aftermath?: { serverUrl: string; token: string };
    /** A paired host's window (remote access): which host. Absent in this Mac's own window. */
    aftermathRemote?: { hostId: string; hostName: string };
    /** Native shell helpers; a separate global so `aftermath` keeps its two keys. */
    aftermathShell?: {
      pickFolder: () => Promise<string | null>;
      /** Settings → Sign-in: saves (Keychain) or, with `null`, clears the Google OAuth client. */
      setGoogleClient: (v: { clientId: string; clientSecret: string } | null) => Promise<void>;
      /** Whether a Google OAuth client is saved; the client itself never comes back. */
      googleClientConfigured: () => Promise<boolean>;
      /** Sign-in: opens the server's own `http://localhost:<port>/auth/…` URL in the system browser; `false` when refused. */
      openAuthUrl?: (url: string) => Promise<boolean>;
      /** Whether the window can be seen, on every minimise/hide/restore/show; returns the remover. */
      onWindowShown?: (listener: (shown: boolean) => void) => () => void;
      /** Whether the window can be seen right now. */
      windowShown?: () => boolean;
      /** Settings → Other Macs → Connect: opens (or focuses) that paired host's window. */
      openRemoteWindow?: (hostId: string) => Promise<boolean>;
    };
  }
}
export {};
