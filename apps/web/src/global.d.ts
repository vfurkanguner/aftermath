// Injected by the Electron preload; absent in a plain browser.
declare global {
  interface Window {
    aftermath?: { serverUrl: string; token: string };
    /** A paired host's window (remote access): which host. Absent in this Mac's own window. */
    aftermathRemote?: { hostId: string; hostName: string };
    /** Native shell helpers; a separate global so `aftermath` keeps its two keys. */
    aftermathShell?: {
      pickFolder: () => Promise<string | null>;
      /** Settings › Computer use: Screen Recording and Accessibility now; `ask` asks macOS for what is missing. */
      computerPermissions?: (ask: boolean) => Promise<{ screenRecording: boolean; accessibility: boolean }>;
      /** Settings › Computer use: opens System Settings at that privacy pane. */
      openPrivacyPane?: (pane: "screen" | "accessibility") => void;
      /** The theme's background (`#rrggbb`): the window takes it, and the next one opens in it. */
      setWindowBackground?: (color: string) => void;
      /** Settings → Sign-in: saves (Keychain) or, with `null`, clears the Google OAuth client. */
      setGoogleClient: (v: { clientId: string; clientSecret: string } | null) => Promise<void>;
      /** Whether a Google OAuth client is saved; the client itself never comes back. */
      googleClientConfigured: () => Promise<boolean>;
      /** Settings → Sign-in → Apple (amendment 2026-12-10): saves (Keychain) or, with `null`, clears Sign in with Apple's client. */
      setAppleClient?: (v: { servicesId: string; teamId: string; keyId: string; privateKey: string; returnUrl: string } | null) => Promise<void>;
      appleClientConfigured?: () => Promise<boolean>;
      /** Settings → Sign-in → Email: saves (Keychain) or, with `null`, clears the Cloudflare sender. */
      setEmailSender?: (v: { accountId: string; apiToken: string; from: string } | null) => Promise<void>;
      emailSenderConfigured?: () => Promise<boolean>;
      /** Sign-in: opens the server's own `http://localhost:<port>/auth/…` URL in the system browser; `false` when refused. */
      openAuthUrl?: (url: string) => Promise<boolean>;
      /** Whether the window can be seen, on every minimise/hide/restore/show; returns the remover. */
      onWindowShown?: (listener: (shown: boolean) => void) => () => void;
      /** Whether the window can be seen right now. */
      windowShown?: () => boolean;
      /** The app menu's items that act in the page (File › Reopen Closed Tab); returns the remover. */
      onMenuCommand?: (listener: (command: string) => void) => () => void;
      /** Settings → Other Macs → Connect: opens (or focuses) that paired host's window. */
      openRemoteWindow?: (hostId: string) => Promise<boolean>;
      /** Dictation in the composer: the desktop's on-device recogniser (absent in a browser). */
      dictation?: DictationBridge;
      /** The browser pane (this Mac's own window only; absent in a host's window or a browser). */
      browser?: BrowserBridge;
    };
  }

  /** Mirrors `apps/desktop/src/ipc.ts` (`DictationReadiness`, `DictationEvent`). */
  type DictationReadiness =
    | {
        readonly ok: true;
        readonly locales: readonly string[];
        readonly installed: readonly string[];
        readonly fakeMicrophone?: boolean;
      }
    | {
        readonly ok: false;
        readonly reason: "unsupported-os" | "no-helper" | "engine-unavailable" | "helper-failed" | "mic-denied" | "mic-restricted";
      };

  type DictationEvent =
    | { readonly type: "state"; readonly id: string; readonly state: "preparing" | "downloading" | "listening" }
    | { readonly type: "text"; readonly id: string; readonly final: string; readonly volatile: string }
    | { readonly type: "error"; readonly id: string; readonly reason: string; readonly detail: string }
    | { readonly type: "done"; readonly id: string; readonly text: string; readonly cancelled: boolean };

  /** Mirrors `apps/desktop/src/ipc.ts` (`BrowserRect`, `BrowserState`, `BrowserEvent`). */
  interface BrowserRect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }
  interface BrowserState {
    readonly chatKey: string;
    readonly tabId: string;
    readonly url: string;
    readonly title: string;
    readonly loading: boolean;
    readonly canGoBack: boolean;
    readonly canGoForward: boolean;
    readonly error: string | null;
    readonly favicon: string | null;
    readonly discarded: boolean;
  }
  interface BrowserTabHint {
    readonly id: string;
    readonly url?: string;
    readonly title?: string;
  }
  type BrowserEvent =
    | { readonly type: "state"; readonly state: BrowserState }
    | { readonly type: "tab-opened"; readonly chatKey: string; readonly tabId: string; readonly activate: boolean }
    | { readonly type: "tab-closed"; readonly chatKey: string; readonly tabId: string }
    | { readonly type: "selected"; readonly chatKey: string; readonly tabId: string }
    | { readonly type: "shortcut"; readonly chatKey: string; readonly tabId: string; readonly id: "new-tab" | "close-tab" };
  type BrowserAction = "back" | "forward" | "reload" | "stop" | "devtools";
  /** Every call names one browser tab: the chat's key and the Browser side tab's id. */
  interface BrowserBridge {
    show: (chatKey: string, tabId: string, projectId: string, rect: BrowserRect) => void;
    hide: (chatKey: string, tabId: string) => void;
    navigate: (chatKey: string, tabId: string, projectId: string, url: string) => Promise<boolean>;
    action: (chatKey: string, tabId: string, action: BrowserAction) => void;
    close: (chatKey: string, tabId: string) => void;
    rekey: (from: string, to: string) => void;
    state: (chatKey: string, tabId: string) => Promise<BrowserState | null>;
    /** Registers the chat's Browser side tabs (in order), the active one and the tab cap. */
    tabs: (chatKey: string, tabs: readonly BrowserTabHint[], active: string | null, cap: number) => void;
    onEvent: (listener: (event: BrowserEvent) => void) => () => void;
  }

  interface DictationBridge {
    /** `{ microphone: false }`: the recogniser only, no microphone prompt. */
    prepare: (options?: { microphone?: boolean }) => Promise<DictationReadiness>;
    start: (id: string, locale: string, words: readonly string[]) => void;
    audio: (id: string, pcm: Uint8Array) => void;
    stop: (id: string) => void;
    cancel: (id: string) => void;
    onEvent: (listener: (event: DictationEvent) => void) => () => void;
  }
}
export {};
