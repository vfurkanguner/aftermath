// Injected by the Electron preload; absent in a plain browser.
declare global {
  interface Window {
    aftermath?: { serverUrl: string; token: string };
    /** Native shell helpers; a separate global so `aftermath` keeps its two keys. */
    aftermathShell?: { pickFolder: () => Promise<string | null> };
  }
}
export {};
