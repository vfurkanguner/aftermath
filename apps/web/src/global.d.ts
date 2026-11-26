// Injected by the Electron preload; absent in a plain browser.
declare global {
  interface Window {
    aftermath?: { serverUrl: string; token: string };
  }
}
export {};
