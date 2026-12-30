// Injected by the Electron preload; absent in a plain browser.
declare global {
  interface Window {
    aftermath?: { serverUrl: string; token: string };
    /** A paired host's window (remote access): which host. Absent in this Mac's own window. */
    aftermathRemote?: { hostId: string; hostName: string };
    /** Native shell helpers; a separate global so `aftermath` keeps its two keys. */
    aftermathShell?: {
      pickFolder: () => Promise<string | null>;
      /** Settings › Computer use: opens System Settings at that privacy pane (where "Aftermath Computer Use" is listed). */
      openPrivacyPane?: (pane: "screen" | "accessibility") => void;
      /** The theme's background (`#rrggbb`): the window takes it, and the next one opens in it. */
      setWindowBackground?: (color: string) => void;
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
      /** A host's window: this Mac's own window comes to the front; `addMac` opens "Add another Mac" there. */
      showMainWindow?: (addMac: boolean) => Promise<boolean>;
      /** Opens System Settings › Privacy & Security › Local Network (pairing could not reach a Mac). */
      openLocalNetworkSettings?: () => Promise<boolean>;
      /** Opens the Mail app (sign-in, "Check your email"). */
      openMailApp?: () => Promise<boolean>;
      /** Dictation in the composer: the desktop's on-device recogniser (absent in a browser). */
      dictation?: DictationBridge;
      /** Voice mode (UI v3 P8d): the agent's reply read aloud by macOS's speech (absent in a browser). */
      speechOut?: SpeechOutBridge;
      /** The Whisper model dictation can run on (absent in a browser or an older desktop shell). */
      whisper?: WhisperBridge;
      /** The browser pane (this Mac's own window only; absent in a host's window or a browser). */
      browser?: BrowserBridge;
      /** Chrome session import (this Mac's own window only): names and counts, never a cookie value. */
      chromeImport?: ChromeImportBridge;
      /**
       * `aftermath://` links (UI v3 P8e, this Mac's own window only): each link the main hands this
       * window, the one waiting now included; returns the remover. Never a URL: a token or a kind.
       */
      onAppLink?: (listener: (event: AppLinkEvent) => void) => () => void;
      /** AFT-636 (remote host windows only): shows a forwarded host notification in this Mac's notification centre. */
      showRemoteNotification?: (payload: {
        readonly notificationId: string;
        readonly title: string;
        readonly body: string;
        readonly silent: boolean;
        readonly projectId: string | null;
        readonly threadId: string | null;
        readonly cardId: string | null;
      }) => void;
      /** AFT-636 (remote host windows only): fires when the owner clicks one of this host's forwarded notifications. */
      onRemoteNotificationClick?: (
        listener: (target: { readonly projectId: string; readonly threadId: string; readonly cardId: string | null }) => void,
      ) => () => void;
    };
  }

  /** Mirrors `apps/desktop/src/ipc.ts` (`AppLinkEvent`). */
  type AppLinkEvent =
    | { readonly kind: "add-mac" }
    | { readonly kind: "join"; readonly token: string }
    | { readonly kind: "invalid-join" }
    | { readonly kind: "unsupported" };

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
    readonly picking: boolean;
    readonly agent: "using" | "taken" | null;
  }
  interface BrowserPick {
    readonly id: string;
    readonly kind: "button" | "link" | "field" | "heading" | "image" | "text" | "area";
    readonly label: string;
    readonly selector: string;
    readonly html: string;
    readonly url: string;
    readonly title: string;
    readonly picture: string | null;
    readonly region: BrowserRect;
    readonly before: string | null;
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
    | { readonly type: "shortcut"; readonly chatKey: string; readonly tabId: string; readonly id: "new-tab" | "close-tab" | "address" }
    | { readonly type: "picked"; readonly chatKey: string; readonly tabId: string; readonly pick: BrowserPick }
    | { readonly type: "pick-gone"; readonly chatKey: string; readonly tabId: string; readonly id: string; readonly gone: boolean }
    | { readonly type: "download"; readonly chatKey: string; readonly tabId: string; readonly download: BrowserDownload };
  /** A file a page downloaded into ~/Downloads (saved there, never opened). */
  interface BrowserDownload {
    readonly id: string;
    readonly name: string;
    readonly path: string;
    readonly state: "progressing" | "completed" | "cancelled" | "interrupted";
  }
  type BrowserAction = "back" | "forward" | "reload" | "stop" | "devtools" | "take-over" | "give-back";
  /** Every call names one browser tab: the chat's key and the Browser side tab's id. */
  interface BrowserBridge {
    show: (chatKey: string, tabId: string, projectId: string, rect: BrowserRect) => void;
    hide: (chatKey: string, tabId: string) => void;
    navigate: (chatKey: string, tabId: string, projectId: string, url: string) => Promise<boolean>;
    action: (chatKey: string, tabId: string, action: BrowserAction) => void;
    close: (chatKey: string, tabId: string) => void;
    rekey: (from: string, to: string) => void;
    /** Shows a finished download in Finder (selected, never opened). */
    revealDownload: (id: string) => void;
    state: (chatKey: string, tabId: string) => Promise<BrowserState | null>;
    /** Registers the chat's Browser side tabs (in order), the active one and the tab cap. */
    tabs: (chatKey: string, tabs: readonly BrowserTabHint[], active: string | null, cap: number) => void;
    /** Selects elements on the page, or stops; `says`: the line at its bottom instead of its own. */
    pick: (chatKey: string, tabId: string, on: boolean, says: string | null) => void;
    /** Which selected elements stay, and what they say of themselves (`null`: "Selected"). */
    keepPicks: (chatKey: string, tabId: string, ids: readonly string[], mark: string | null) => void;
    /** That place of the page as it looks now, or null when it is not on the screen. */
    region: (chatKey: string, tabId: string, rect: BrowserRect) => Promise<string | null>;
    /** The line over a page the agent is using, with its Take over button; null takes it away. */
    pill: (chatKey: string, tabId: string, text: string | null, button: string) => void;
    onEvent: (listener: (event: BrowserEvent) => void) => () => void;
  }

  type ChromeImportFailure = "no-chrome" | "no-profile" | "locked" | "no-cookies" | "bad-db" | "no-key" | "keychain-denied" | "failed";
  interface ChromeImportStatus {
    readonly lastImport: {
      readonly at: number;
      readonly profileDir: string;
      readonly profileName: string;
      readonly sites: readonly string[] | null;
      readonly cookies: number;
    } | null;
    readonly projects: readonly string[];
  }
  interface ChromeProfileView {
    readonly dir: string;
    readonly name: string;
    readonly email: string | null;
    readonly avatar: string | null;
  }
  type ChromeImportResult =
    | {
        readonly ok: true;
        readonly status: ChromeImportStatus;
        readonly imported: number;
        readonly skipped: { readonly partitioned: number; readonly expired: number; readonly unreadable: number; readonly refused: number };
      }
    | { readonly ok: false; readonly reason: ChromeImportFailure };
  interface ChromeImportBridge {
    status: () => Promise<ChromeImportStatus>;
    profiles: () => Promise<{ readonly ok: true; readonly profiles: readonly ChromeProfileView[] } | { readonly ok: false; readonly reason: ChromeImportFailure }>;
    sites: (
      profileDir: string,
    ) => Promise<{ readonly ok: true; readonly sites: readonly { readonly site: string; readonly cookies: number }[] } | { readonly ok: false; readonly reason: ChromeImportFailure }>;
    run: (profileDir: string, profileName: string, sites: readonly string[] | null, projectIds: readonly string[]) => Promise<ChromeImportResult>;
    remove: () => Promise<ChromeImportStatus>;
  }

  type SpeechOutResult =
    | { readonly ok: true; readonly completed: boolean }
    | { readonly ok: false; readonly reason: "unsupported-os" | "invalid" | "failed" };

  interface SpeechVoice {
    readonly id: string;
    readonly name: string;
    /** BCP-47 ("tr-TR"). */
    readonly language: string;
    /** 1 default, 2 enhanced, 3 premium. */
    readonly quality: number;
  }

  interface SpeechOutBridge {
    /** Speaks `text` (a fresh `id` each time; it stops any other); resolves when it ends or is stopped. */
    speak: (id: string, text: string, voice: string) => Promise<SpeechOutResult>;
    /** The voices on this Mac (absent in an older desktop shell). */
    voices?: () => Promise<readonly SpeechVoice[]>;
    /** Stops what this window speaks. */
    stop: () => void;
  }

  /** `size`: the whole download, in bytes. `preparing`: macOS compiles it for this Mac. */
  type WhisperStatus =
    | { readonly state: "absent"; readonly size: number; readonly error?: "network" | "disk" | "check" | "prepare" }
    | { readonly state: "downloading"; readonly size: number; readonly received: number }
    | { readonly state: "preparing"; readonly size: number }
    | { readonly state: "ready"; readonly size: number };

  interface WhisperBridge {
    status: () => Promise<WhisperStatus | null>;
    /** Downloads the model, or goes on with a stopped download. */
    download: () => void;
    cancel: () => void;
    remove: () => void;
    onStatus: (listener: (status: WhisperStatus) => void) => () => void;
  }

  interface DictationBridge {
    /** `{ microphone: false }`: the recogniser only, no microphone prompt. */
    prepare: (options?: { microphone?: boolean }) => Promise<DictationReadiness>;
    start: (id: string, locale: string, words: readonly string[], engine: "apple" | "whisper") => void;
    audio: (id: string, pcm: Uint8Array) => void;
    stop: (id: string) => void;
    cancel: (id: string) => void;
    openPrivacySettings?: (kind: "microphone" | "speech") => Promise<boolean>;
    onEvent: (listener: (event: DictationEvent) => void) => () => void;
  }
}
export {};
