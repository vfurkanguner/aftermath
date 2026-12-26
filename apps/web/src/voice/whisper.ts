import { useSyncExternalStore } from "react";
import { isRemoteWindow } from "@/remote/remote-config";
import { useDictationPrefs } from "./dictation-prefs";

/*
 * The Whisper model on this Mac, as the desktop reports it: absent, downloading, preparing or
 * ready. `null` where there is none to have (a browser, a host's window, an older desktop shell).
 */

const bridge = (): WhisperBridge | undefined => (isRemoteWindow() ? undefined : window.aftermathShell?.whisper);

let status: WhisperStatus | null = null;
let watching = false;
const listeners = new Set<() => void>();
const set = (next: WhisperStatus | null): void => {
  status = next;
  for (const l of listeners) l();
};

const subscribe = (l: () => void): (() => void) => {
  listeners.add(l);
  const api = bridge();
  if (!watching && api !== undefined) {
    watching = true;
    api.onStatus(set);
    void api.status().then(set, () => undefined);
  }
  return () => listeners.delete(l);
};

export const useWhisperStatus = (): WhisperStatus | null => useSyncExternalStore(subscribe, () => status);

/** Dictations run on Whisper: it is chosen and its model is here (else Apple's recogniser runs). */
export const useWhisperActive = (): boolean => {
  const { engine } = useDictationPrefs();
  return useWhisperStatus()?.state === "ready" && engine === "whisper";
};

export const downloadWhisper = (): void => bridge()?.download();
export const cancelWhisper = (): void => bridge()?.cancel();
/** Deletes the model; dictation goes back to Apple's recogniser. */
export const removeWhisper = (): void => bridge()?.remove();
